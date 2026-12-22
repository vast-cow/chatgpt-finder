import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findBrowsers, searchBrowserNames, withBrowser } from "./browsers.ts";
import type { Browser, SearchConfig, VisitBrowser } from "./browsers.ts";
import { createDocumentSegmenter } from "./segment-documents.ts";
import { isSearchToken } from "./tokenize.ts";
import { searchFields } from "./types.ts";
import type { SearchDocument, SegmentedDocument } from "./types.ts";

const cacheVersion = 1;
const cacheConcurrency = 4;
const batchTarget = 1024 * 1024;
// These bundle revisions changed how the segmenter is initialized without changing its tokens.
const injectableSegmenter = "77df5fe9654c78e2df17c578fd5e121f9686d66a5bd27cdcfd21f0a0f79427c4";
const standaloneSegmenter = "c7cf1358f4e9ebbe944841431fb3c724bf7968e43dec78d422764313147a08b6";
const compatibleSegmenter = "47b77f86254f77e2dc049f608da8c0a4660e1a93a444bc3497ca06f525f089ad";
const legacySegmenter = "ab22262ca5071e6fe6ab3ce021bfa71b8daa76eaefa476554ac38bb2f31fa4ad";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const cacheFilename = (id: string) => `${digest(id)}.json`;
const cacheFilePattern = /^[a-f0-9]{64}\.json$/;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateDocument(value: unknown, source: SearchDocument): SegmentedDocument {
  if (!record(value) || value.id !== source.id || Object.keys(value).length !== searchFields.length + 1) {
    throw new Error(`Invalid segmentation document for ${source.id}.`);
  }
  for (const field of searchFields) {
    const entries = value[field];
    if (!Array.isArray(entries)) throw new Error(`Invalid segmentation field ${source.id}/${field}.`);
    const seen = new Set<string>();
    let length = 0;
    // Bound the total even when browser Unicode tables differ from Node's.
    const input = source[field];
    const limit = /^[\x00-\x7f]*$/.test(input) ? input.length : input.length * 32;
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 2) {
        throw new Error(`Invalid token entry in ${source.id}/${field}.`);
      }
      const [token, count] = entry;
      if (typeof token !== "string" || !(isSearchToken(token) || /\p{Cn}/u.test(token)) ||
          seen.has(token) || !Number.isSafeInteger(count) || count < 1) {
        throw new Error(`Invalid token or count in ${source.id}/${field}.`);
      }
      seen.add(token);
      length += token.length * count;
      if (length > limit) throw new Error(`Token counts exceed the input length in ${source.id}/${field}.`);
    }
  }
  return value as SegmentedDocument;
}

interface Batch {
  number: number;
  input: SearchDocument[];
  json: string;
  bytes: number;
  save?: (documents: SegmentedDocument[]) => Promise<void>;
}

interface CacheMiss {
  offset: number;
  source: SearchDocument;
  path: string;
  key: string;
  json?: string;
}

async function forEachCacheItem<T>(
  items: readonly T[], signal: AbortSignal, operation: (item: T, index: number) => Promise<void>,
) {
  for (let start = 0; start < items.length; start += cacheConcurrency) {
    const settled = await Promise.allSettled(items.slice(start, start + cacheConcurrency).map(async (item, index) => {
      signal.throwIfAborted();
      await operation(item, start + index);
    }));
    for (const result of settled) if (result.status === "rejected") throw result.reason;
  }
  signal.throwIfAborted();
}

function* createBatches(input: CacheMiss[], first: number): Generator<Batch, void> {
  let offset = 0;
  let next: { json: string; bytes: number } | undefined;
  for (let number = first; offset < input.length; number++) {
    const prefix = `{"batch":${number},"documents":[`;
    let bytes = prefix.length + 2; // Include the closing bracket and brace.
    const serialized: string[] = [];
    const start = offset;
    while (offset < input.length) {
      if (!next) {
        const entry = input[offset];
        const json = entry.json ?? JSON.stringify(entry.source);
        entry.json = undefined;
        next = { json, bytes: Buffer.byteLength(json, "utf8") };
      }
      const added = next.bytes + (serialized.length ? 1 : 0);
      if (serialized.length && bytes + added > batchTarget) break;
      serialized.push(next.json);
      bytes += added;
      offset++;
      next = undefined;
    }
    yield { number, input: input.slice(start, offset).map(({ source }) => source),
      json: prefix + serialized.join(",") + "]}", bytes };
  }
}

function validateBatch(value: unknown, batch: Batch) {
  if (record(value) && typeof value.error === "string") throw new Error(`Browser segmentation failed: ${value.error}`);
  if (!record(value) || value.batch !== batch.number || Object.keys(value).length !== 2) {
    throw new Error(`Invalid segmentation response for batch ${batch.number}.`);
  }
  if (!Array.isArray(value.documents) || value.documents.length !== batch.input.length) {
    throw new Error(`Expected segmentation for ${batch.input.length} conversation(s) in batch ${batch.number}.`);
  }
  return value.documents.map((document, index) => validateDocument(document, batch.input[index]));
}

async function readResult(request: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) throw new Error("The browser segmentation response exceeded its size limit.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function serveSegmentation(script: string) {
  const prefix = `/${randomUUID()}/`;
  const jobs = new Map<string, (request: IncomingMessage, response: ServerResponse, resource: string) => void>();
  const send = (response: ServerResponse, type: string, content: string) =>
    response.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" }).end(content);
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    if (!path.startsWith(prefix)) {
      response.writeHead(404).end();
      return;
    }
    const [name, resource, extra] = path.slice(prefix.length).split("/");
    const job = jobs.get(name);
    if (!job || resource === undefined || extra !== undefined) {
      response.writeHead(404).end();
      return;
    }
    if (request.method === "GET" && resource === "") {
      send(response, "text/html; charset=utf-8",
        '<!doctype html><meta charset="utf-8"><title>Search indexing</title><script type="module" src="./segment.js"></script>');
    } else if (request.method === "GET" && resource === "segment.js") {
      send(response, "text/javascript; charset=utf-8", script);
    } else {
      job(request, response, resource);
    }
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("Could not open the search segmentation server.");
  return {
    async run(
      name: string, batches: AsyncGenerator<Batch>, first: Batch, visit: VisitBrowser, timeout: number,
      cancel: (error: unknown) => void,
    ) {
      let resolve!: (count: number) => void;
      let reject!: (error: unknown) => void;
      const result = new Promise<number>((onResult, onError) => {
        resolve = onResult;
        reject = onError;
      });
      let phase: "input" | "loading" | "result" | "saving" | "finished" = "input";
      let initial: Batch | undefined = first;
      let batch: Batch;
      let count = 0;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let pending: Promise<void> | undefined;
      let incoming: IncomingMessage | undefined;

      function fail(error: unknown) {
        phase = "finished";
        clearTimeout(deadline);
        cancel(error);
        reject(error);
      }

      function armDeadline() {
        clearTimeout(deadline);
        deadline = setTimeout(() => fail(new Error(`Timed out after ${timeout} ms.`)), timeout);
      }

      jobs.set(name, (request, response, resource) => {
        if (request.method === "GET" && resource === "input") {
          if (phase !== "input") {
            response.writeHead(409).end();
            fail(new Error("Unexpected search batch request before the previous batch completed."));
            return;
          }
          phase = "loading";
          pending = (initial ? Promise.resolve({ done: false as const, value: initial }) : batches.next())
            .then((next) => {
              if (phase !== "loading") return;
              if (next.done) {
                phase = "finished";
                clearTimeout(deadline);
                response.writeHead(204, { "Cache-Control": "no-store" }).end();
                resolve(count);
                return;
              }
              batch = next.value;
              phase = "result";
              armDeadline();
              send(response, "application/json", batch.json);
            }).catch((error: unknown) => {
              response.writeHead(500).end();
              fail(error);
            });
          initial = undefined;
          return;
        }

        if (request.method !== "POST" || resource !== "result" ||
            request.headers["content-type"] !== "application/json") {
          response.writeHead(404).end();
          return;
        }
        // An initialization failure can be reported before the first input request.
        if (phase !== "result" && !(phase === "input" && count === 0)) {
          response.writeHead(409).end();
          fail(new Error("Unexpected search batch result."));
          return;
        }
        const current = phase === "result" ? batch : undefined;
        phase = "saving";
        incoming = request;
        pending = readResult(request, 4096 + (current?.bytes ?? 0) * 64).then(async (data) => {
          if (phase === "finished") return;
          if (!current) {
            if (record(data) && typeof data.error === "string") throw new Error(`Browser segmentation failed: ${data.error}`);
            throw new Error("Unexpected search batch result before input was requested.");
          }
          const documents = validateBatch(data, current);
          clearTimeout(deadline);
          await current.save?.(documents);
          if (phase !== "saving") return;
          count++;
          phase = "input";
          armDeadline();
          response.writeHead(204).end();
        }).catch((error: unknown) => {
          response.writeHead(400).end();
          fail(error);
        });
      });

      armDeadline();
      try {
        return await visit(`http://127.0.0.1:${address.port}${prefix}${name}/`, result, null);
      } catch (error) {
        cancel(error);
        throw error;
      } finally {
        phase = "finished";
        jobs.delete(name);
        clearTimeout(deadline);
        if (incoming && !incoming.complete) incoming.destroy();
        await pending;
        await batches.return(undefined);
      }
    },
    async close() {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}

async function readCache(path: string, key: string, source: SearchDocument) {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    if (record(value) && value.key === key && record(value.document) &&
        value.checksum === digest(JSON.stringify(value.document))) {
      return validateDocument(value.document, source);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && code !== "ENOENT") throw error;
    // Invalid or stale cache entries are replaced by the next successful batch.
  }
}

async function writeCache(path: string, key: string, document: SegmentedDocument, work: string) {
  const temporary = join(work, `segment-${randomUUID()}.tmp`);
  try {
    const checksum = digest(JSON.stringify(document));
    await writeFile(temporary, JSON.stringify({ key, checksum, document }), { flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function isCacheDirectory(path: string) {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function cleanSearchCache(directory: string, conversationIds: readonly string[], signal?: AbortSignal) {
  const valid = new Set(conversationIds.map(cacheFilename));
  let deleted = 0;
  const warn = (error: unknown) => console.warn("Could not clean up the search cache.", error);
  try {
    if (await isCacheDirectory(directory)) {
      for (const name of [...searchBrowserNames, "icu4x"]) {
        signal?.throwIfAborted();
        const path = join(directory, name);
        try {
          if (!await isCacheDirectory(path)) continue;
          for (const entry of await readdir(path, { withFileTypes: true })) {
            signal?.throwIfAborted();
            if (!entry.isFile() || !cacheFilePattern.test(entry.name) || valid.has(entry.name)) continue;
            try {
              await unlink(join(path, entry.name));
              deleted++;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") warn(error);
            }
          }
        } catch (error) {
          signal?.throwIfAborted();
          warn(error);
        }
      }
    }
  } catch (error) {
    signal?.throwIfAborted();
    warn(error);
  }
  console.log(`Search cache cleanup: deleted ${deleted} obsolete file(s).`);
}

interface SegmentationOptions {
  cacheDirectory: string;
  workDirectory: string;
  refresh?: boolean;
  browsers?: Browser[];
  signal?: AbortSignal;
}

export async function segmentBatches(
  inputs: () => AsyncIterable<SearchDocument[]>, config: SearchConfig, options: SegmentationOptions,
  save: (browser: number, batch: number, documents: SegmentedDocument[]) => Promise<void>,
) {
  const failure = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, failure.signal]) : failure.signal;
  try {
    signal.throwIfAborted();
    if (!Number.isInteger(config.concurrency) || config.concurrency < 1) throw new Error("Search concurrency must be a positive integer.");
    if (!Number.isInteger(config.timeout) || config.timeout < 1 || config.timeout > 2_147_483_647) {
      throw new Error("Search timeout must be a positive number of milliseconds up to 2147483647.");
    }
    const browsers = options.browsers ?? await findBrowsers(config, signal);
    signal.throwIfAborted();
    const bundle = async (entry: string) => (await build({
      entryPoints: [fileURLToPath(new URL(entry, import.meta.url))], bundle: true, write: false,
      platform: "browser", format: "esm", target: ["chrome120", "firefox121", "safari17"], minify: true,
    })).outputFiles[0].text;
    const [script, segmenter] = await Promise.all([
      bundle("./segment-page.ts"),
      config.cache ? bundle("./segment-documents.ts").then(digest) : undefined,
    ]);
    let tokenizer = segmenter;
    if (segmenter === injectableSegmenter) tokenizer = standaloneSegmenter;
    if (segmenter === compatibleSegmenter) tokenizer = legacySegmenter;
    signal.throwIfAborted();
    let server: ReturnType<typeof serveSegmentation> | undefined;
    let next = 0;
    const work = await mkdtemp(join(options.workDirectory, "browsers-"));
    async function processSource(
      index: number, name: string, version: string, fingerprint: unknown[],
      sourceSignal: AbortSignal, run: (batches: AsyncGenerator<Batch>, first: Batch) => Promise<void>,
    ) {
      sourceSignal.throwIfAborted();
      const directory = join(options.cacheDirectory, name);
      if (config.cache) await mkdir(directory, { recursive: true });
      let cachedCount = 0;
      let pendingCount = 0;

      async function* prepare() {
        let group = 0;
        let number = 1;
        for await (const input of inputs()) {
          sourceSignal.throwIfAborted();
          const segmented: SegmentedDocument[] = new Array(input.length);
          const misses: (CacheMiss | undefined)[] = new Array(input.length);
          await forEachCacheItem(input, sourceSignal, async (source, offset) => {
            const path = join(directory, cacheFilename(source.id));
            const json = config.cache ? JSON.stringify(source) : undefined;
            const key = json === undefined ? "" : digest(JSON.stringify([...fingerprint, digest(json)]));
            const cached = config.cache && !options.refresh ? await readCache(path, key, source) : undefined;
            if (cached) {
              cachedCount++;
              segmented[offset] = cached;
            } else {
              pendingCount++;
              misses[offset] = { offset, source, path, key, json };
            }
          });
          const missing = misses.filter((entry) => entry !== undefined);
          let processed = 0;
          for (const batch of createBatches(missing, number)) {
            sourceSignal.throwIfAborted();
            const entries = missing.slice(processed, processed + batch.input.length);
            processed += entries.length;
            number++;
            yield { ...batch, async save(documents: SegmentedDocument[]) {
              await forEachCacheItem(documents, sourceSignal, async (document, index) => {
                const { offset, path, key } = entries[index];
                if (config.cache) await writeCache(path, key, document, work);
                segmented[offset] = document;
              });
            } };
          }
          sourceSignal.throwIfAborted();
          await save(index, group++, segmented);
        }
      }
      const batches = prepare();
      const first = await batches.next();
      if (!first.done) {
        try {
          await run(batches, first.value);
        } finally {
          await batches.return(undefined);
        }
      }
      console.log(`Search segmentation ${name} (${version}): ${cachedCount} cached, ${pendingCount} to segment.`);
    }

    async function processBrowsers() {
      while (!signal.aborted && next < browsers.length) {
        const index = next++;
        const browser = browsers[index];
        await withBrowser(browser, join(work, browser.name), config.timeout, signal, async ({ version, visit }) => {
          const cancelled = new AbortController();
          const sourceSignal = AbortSignal.any([signal, cancelled.signal]);
          const fingerprint = [cacheVersion, tokenizer, browser.name, browser.executable, version];
          await processSource(index, browser.name, version, fingerprint, sourceSignal, async (batches, first) => {
            const endpoint = await (server ??= serveSegmentation(script));
            const count = await endpoint.run(browser.name, batches, first, visit, config.timeout,
              (error) => cancelled.abort(error));
            console.log(`Search segmentation ${browser.name}: processed ${count} batch(es).`);
          });
        });
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(config.concurrency, browsers.length) }, () =>
        processBrowsers().catch((error: unknown) => failure.abort(error))));
      signal.throwIfAborted();
      const icuPackage = new URL("../package.json", import.meta.resolve("icu"));
      const { version } = JSON.parse(await readFile(icuPackage, "utf8"));
      const implementation = config.cache ? digest(await readFile(new URL("./icu-tokenizer.ts", import.meta.url), "utf8")) : undefined;
      const fingerprint = [cacheVersion, segmenter, implementation, version,
        process.versions.node, process.versions.icu, process.versions.unicode];
      await processSource(browsers.length, "icu4x", version, fingerprint, signal, async (batches, first) => {
        const { createIcuTokenizer } = await import("./icu-tokenizer.ts");
        const segment = createDocumentSegmenter(createIcuTokenizer());
        async function segmentBatch(batch: Batch) {
          signal.throwIfAborted();
          await batch.save?.(segment(batch.input).map((result, index) => validateDocument(result, batch.input[index])));
        }
        await segmentBatch(first);
        for await (const batch of batches) await segmentBatch(batch);
      });
    } finally {
      try {
        if (server) await server.then(({ close }) => close(), () => {});
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    }
  } catch (error) {
    if (options.signal?.aborted && error === options.signal.reason) throw error;
    throw new Error(`Search indexing failed. ${error instanceof Error ? error.message : String(error)}\n` +
      "In site.config.ts, set search.browsers entries to true for auto-detection, false to disable them, " +
      "or an executable path. WebKitGTK also requires Xvfb. Increase search.timeout for slow browser startup or segmentation.",
    { cause: error });
  }
}

export async function collectSegmentations(
  documents: readonly SearchDocument[], config: SearchConfig, options: SegmentationOptions,
): Promise<SegmentedDocument[][]> {
  if (new Set(documents.map(({ id }) => id)).size !== documents.length) {
    throw new Error("Search conversations must have unique IDs.");
  }
  const results: SegmentedDocument[][] = [];
  await segmentBatches(async function* () { yield [...documents]; }, config, options,
    async (browser, _batch, batch) => { results[browser] = batch; });
  return results;
}
