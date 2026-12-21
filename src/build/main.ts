import { build } from "esbuild";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { search, site, siteBase } from "../../site.config.ts";
import { loadAssetMessageIds } from "../archive/asset-metadata.ts";
import { restoreChatGPT } from "../archive/chatgpt.ts";
import { openArchives, readRecords } from "../archive/manifest.ts";
import { writeSearchManifest } from "../search/build.ts";
import { findBrowsers } from "../search/browsers.ts";
import { buildRuns, streamShards } from "../search/merge.ts";
import { cleanSearchCache, segmentBatches } from "../search/segmentation.ts";
import { searchKinds } from "../search/types.ts";
import type { DisplayDocument, SearchDocument } from "../search/types.ts";
import { finderPage } from "../templates/pages.ts";
import { headersFile, pagesHeaders } from "./cache-policy.ts";
import { extractConversation, searchId } from "./extract.ts";
import { createJsonWriter } from "./json.ts";
import { cache, output, root, runBuildOperation } from "./operation.ts";

const searchCache = join(cache, "search");
const base = siteBase();

async function writeAssets(directory: string, revision: string, signal: AbortSignal) {
  const assets = join(directory, "assets");
  const icu = join(assets, "icu");
  const icuSource = fileURLToPath(new URL("../", import.meta.resolve("icu")));
  await mkdir(icu, { recursive: true });
  const target = ["chrome120", "firefox121", "safari17"];
  signal.throwIfAborted();
  // Join all writers before staging can be removed, even if a write failed.
  const writes = await Promise.allSettled([
    copyFile(join(root, "src/styles/site.css"), join(assets, "site.css")),
    build({
      absWorkingDir: root, entryPoints: { site: "src/client/site.ts", "search-worker": "src/client/search-worker.ts" },
      bundle: true, format: "esm", platform: "browser", target,
      define: { __FINDER_DATA_REVISION__: JSON.stringify(revision) },
      outdir: assets, splitting: true, minify: true, logLevel: "warning", chunkNames: "[name]-[hash]",
    }),
    // Keep ICU4X in its own entry so failed module loads can be retried independently.
    build({
      absWorkingDir: root, entryPoints: ["src/search/icu-tokenizer.ts"],
      bundle: true, format: "esm", platform: "browser", target, external: ["fs"],
      outfile: join(icu, "tokenize.js"), minify: true, logLevel: "warning",
    }),
    copyFile(join(icuSource, "icu_capi.wasm"), join(icu, "icu_capi.wasm")),
    copyFile(join(icuSource, "LICENSE"), join(icu, "LICENSE.txt")),
  ]);
  for (const write of writes) if (write.status === "rejected") throw write.reason;
}

async function publish(staging: string, work: string) {
  const previous = join(work, "previous");
  let moved = false;
  try {
    await rename(output, previous);
    moved = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    await rename(staging, output);
  } catch (error) {
    if (moved) await rename(previous, output);
    throw error;
  }
}

async function outputBytes(directory: string, signal: AbortSignal): Promise<number> {
  let bytes = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    signal.throwIfAborted();
    const path = join(directory, entry.name);
    bytes += entry.isDirectory() ? await outputBytes(path, signal) : (await stat(path)).size;
  }
  return bytes;
}

const mib = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1) + " MiB";

await runBuildOperation("Build", async (signal) => {
  const { values: { "refresh-search-cache": refresh } } = parseArgs({
    options: { "refresh-search-cache": { type: "boolean", default: false } },
  });
  const start = performance.now();
  const seconds = () => ((performance.now() - start) / 1000).toFixed(1);
  const { archives, multiple } = await openArchives(join(root, "archive"), signal);
  const inputs = archives.map((archive) => ({ archive, files: archive.files("conversations.json") }))
    .filter(({ files }) => files.length);
  if (!inputs.length) throw new Error("No ChatGPT conversation files (conversations.json) were found in the exports.");
  const browsers = await findBrowsers(search, signal);
  signal.throwIfAborted();
  const work = await mkdtemp(join(cache, "build-"));
  let published = false;
  try {
    const staging = join(work, "site");
    await mkdir(staging);
    const { write: writeJson, sizes: jsonSizes } = createJsonWriter(signal);
    const ordered: DisplayDocument[] = [];
    const occurrences = new Map<string, number>();
    const searchInputs: string[] = [];
    let batch: SearchDocument[] = [];
    let batchBytes = 0;
    let statusAt = 0;
    async function flushSearchBatch() {
      signal.throwIfAborted();
      if (!batch.length) return;
      const path = join(work, `input-${searchInputs.length}.json`);
      await writeFile(path, JSON.stringify(batch));
      searchInputs.push(path);
      batch = [];
      batchBytes = 0;
    }

    for (const { archive, files } of inputs) {
      const libraryAssetMessages = await loadAssetMessageIds(archive, signal);
      for (const file of files) {
        signal.throwIfAborted();
        const records = await readRecords(archive, file);
        for (let index = 0; index < records.length; index++) {
          signal.throwIfAborted();
          const conversation = restoreChatGPT(records[index], libraryAssetMessages);
          records[index] = undefined;
          const id = searchId(conversation.id);
          const occurrence = (occurrences.get(id) ?? 0) + 1;
          if (!multiple && occurrence > 1) throw new Error(`Duplicate conversation ID ${conversation.id}.`);
          occurrences.set(id, occurrence);
          const { meta, search } = extractConversation(conversation, occurrence === 1 ? id : `${id}~${occurrence}`);
          ordered.push(meta);
          const bytes = Buffer.byteLength(JSON.stringify(search));
          if (batch.length >= 96 || batchBytes + bytes > 2 * 1024 * 1024) await flushSearchBatch();
          batch.push(search);
          batchBytes += bytes;
          if (performance.now() >= statusAt) {
            console.log(`Extracted search text for ${ordered.length.toLocaleString("en")} conversations · ${seconds()} s`);
            statusAt = performance.now() + 5000;
          }
        }
      }
    }

    await flushSearchBatch();
    ordered.sort((a, b) => b.published.localeCompare(a.published));
    const segmentFiles: string[][] = searchInputs.map(() => []);
    console.log(`Segmenting ${ordered.length.toLocaleString("en")} conversations in ${searchInputs.length} work batches · ${seconds()} s`);
    await segmentBatches(async function* () {
      for (const path of searchInputs) {
        signal.throwIfAborted();
        yield JSON.parse(await readFile(path, "utf8")) as SearchDocument[];
      }
    }, search, {
      browsers, cacheDirectory: searchCache, workDirectory: work, signal,
      refresh,
    }, async (browser, batch, documents) => {
      const path = join(work, `segments-${batch}-${browser}.json`);
      await writeFile(path, JSON.stringify(documents));
      segmentFiles[batch][browser] = path;
    });
    console.log(`Merging search tokens · ${seconds()} s`);
    const ids = ordered.map(({ id }) => id);
    const runs = await buildRuns(work, segmentFiles, new Map(ids.map((id, index) => [id, ids.length - 1 - index])), signal);
    const manifest = await writeSearchManifest(join(staging, "search"), ordered,
      (kind) => streamShards(work, runs[kind], kind, signal), writeJson, signal);
    await writeAssets(staging, manifest.generation, signal);
    signal.throwIfAborted();
    await writeFile(join(staging, "index.html"), finderPage(base, site.title, manifest.generation));
    await writeFile(join(staging, headersFile), pagesHeaders(base.pathname));
    const bytes = await outputBytes(staging, signal);
    signal.throwIfAborted();
    // Finish publishing or rolling back once the first rename starts.
    await publish(staging, work);
    published = true;
    signal.throwIfAborted();
    if (search.cache) await cleanSearchCache(searchCache, ids, signal);
    signal.throwIfAborted();
    const peak = mib(process.resourceUsage().maxRSS * 1024);
    console.log(`Built ${ordered.length.toLocaleString("en")} ChatGPT conversations in ${seconds()} s.`);
    const reduction = (100 * (1 - jsonSizes.gzip / jsonSizes.json)).toFixed(1);
    console.log(`Output JSON: ${mib(jsonSizes.json)} before compression · ${mib(jsonSizes.gzip)} gzip · ${reduction}% reduction.`);
    console.log(`Output: ${mib(bytes)} · peak Node RSS: ${peak} · search shards: ${searchKinds.map((kind) => `${manifest[kind].length} ${kind}`).join(", ")}.`);
  } finally {
    const previous = join(work, "previous");
    const needsRecovery = !published && await lstat(previous).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return false;
    });
    if (needsRecovery) console.error(`The previous output is still available at ${previous}.`);
    else await rm(work, { recursive: true, force: true });
  }
});
