import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createServer, get } from "node:http";
import type { IncomingHttpHeaders, RequestOptions } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { search } from "../site.config.ts";
import { chatRecord, createBuildFixture } from "./build-fixture.ts";

function request(url: URL, options: RequestOptions = {}) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    get(url, { signal: AbortSignal.timeout(5000), ...options }, async (response) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks) });
      } catch (error) {
        reject(error);
      }
    }).on("error", reject);
  });
}

const etagFor = (body: Buffer) => `W/"${createHash("sha256").update(body).digest("hex")}"`;

test("preview requires a built index file", async (t) => {
  const { directory, output } = await createBuildFixture(t);
  const expectMissingBuild = () => {
    const preview = spawnSync(process.execPath, ["src/build/preview.ts"], {
      cwd: directory, encoding: "utf8", timeout: 5000,
    });
    assert.ifError(preview.error);
    assert.equal(preview.status, 1);
    assert.equal(preview.stdout, "");
    assert.equal(preview.stderr, 'No build found. Run "npm run build" first.\n');
  };

  expectMissingBuild();
  await mkdir(output);
  expectMissingBuild();
  await mkdir(join(output, "index.html"));
  expectMissingBuild();
});

test("build and preview apply the browser cache policy", { timeout: 60_000 }, async (t) => {
  const fixture = await createBuildFixture(t);
  const { chatgpt, directory, output } = fixture;
  const config = { ...search, browsers: { chrome: false, chromium: true, firefox: false, webkitgtk: false } };
  const record = chatRecord("cache", "Cache fixture " + "圧縮 compression ".repeat(48), "$$x^2$$");
  Object.assign(record.mapping.user.message, { metadata: { attachments: [{ id: "file-image" }, { id: "file-download" }] } });
  const download = "Synthetic binary attachment";
  await Promise.all([
    fixture.attachment("file-image.dat", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    fixture.attachment("file-download.dat", download),
    writeFile(join(chatgpt, "cache.json"), JSON.stringify([record])),
  ]);
  const build = () => {
    const result = fixture.build();
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  const readHeaders = () => readFile(join(output, "_headers"), "utf8");
  await fixture.configure(config);
  build();
  const rootHeaders = await readHeaders();
  const basePath = "/private/archive/";
  await fixture.configure(config, basePath);
  build();
  const headers = await readHeaders();
  assert.equal(headers, rootHeaders.replace(/^\//gm, basePath));

  const blocks = headers.trimEnd().split("\n\n").map((block) => block.split("\n"));
  const revalidate = "private, no-cache";
  assert.deepEqual(blocks[0], [`${basePath}*`, `  Cache-Control: ${revalidate}`]);
  assert.ok(blocks.length <= 100);
  const rules = blocks.map(([path, ...lines], i) => {
    if (i > 0) assert.equal(lines.shift(), "  ! Cache-Control");
    assert.ok(lines[0].startsWith("  Cache-Control: "));
    const pattern = path.replaceAll(".", "\\.").replaceAll("*", ".*").replace(/:[a-z]+/g, "[^/]+");
    return { match: new RegExp(`^${pattern}$`), value: lines[0].slice("  Cache-Control: ".length), headers: lines.slice(1) };
  });

  const year = "private, max-age=31536000, immutable";
  const day = "private, max-age=86400";
  assert.deepEqual((await readdir(output)).sort(), ["_headers", "assets", "index.html", "search"]);
  const searchFiles = (await readdir(join(output, "search"))).filter((file) => file !== "manifest.json");
  const chunks = (await readdir(join(output, "assets"))).filter((file) => /-[A-Z0-9]{8}\.js$/.test(file));
  assert.ok(searchFiles.length && chunks.length);
  const files = {
    "": revalidate, "index.html": revalidate,
    "assets/site.css": revalidate, "assets/site.js": revalidate, "assets/search-worker.js": revalidate,
    "search/manifest.json": revalidate, "assets/icu/tokenize.js": day, "assets/icu/icu_capi.wasm": day,
    "assets/icu/LICENSE.txt": day,
    ...Object.fromEntries(searchFiles.map((file) => [`search/${file}`, year])),
    ...Object.fromEntries(chunks.map((file) => [`assets/${file}`, year])),
  };
  for (const [file, expected] of Object.entries(files)) {
    const rule = rules.findLast(({ match }) => match.test(basePath + file));
    assert.equal(rule?.value, expected, file);
    assert.deepEqual(rule.headers, [], file);
  }
  await writeFile(join(chatgpt, "broken.json"), "{");
  const failed = fixture.build();
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stderr, /Could not read archive JSON/);
  assert.equal(await readHeaders(), headers);

  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address() as { port: number };
  await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  const origin = `http://127.0.0.1:${port}`;
  await appendFile(join(directory, "site.config.ts"), `\nsite.previewUrl = ${JSON.stringify(origin)};\n`);
  const preview = spawn(process.execPath, ["src/build/preview.ts"], { cwd: directory, stdio: ["ignore", "pipe", "inherit"] });
  const exit = once(preview, "exit");
  const previewRequest = (file: string, options?: RequestOptions) => request(new URL(basePath + file, origin), options);
  try {
    await Promise.race([
      once(preview.stdout, "data", { signal: AbortSignal.timeout(5000) }),
      exit.then(([code]) => assert.fail(`Preview exited during startup (${code})`)),
    ]);
    for (const [file, expected] of Object.entries(files)) {
      const result = await previewRequest(file, { method: "HEAD" });
      assert.equal(result.status, 200, file);
      assert.equal(result.headers["cache-control"], expected, file);
      assert.equal(result.body.length, 0, file);
    }
    await writeFile(join(output, "search/title-unhashed.json"), "{}");
    assert.equal((await previewRequest("search/title-unhashed.json")).headers["cache-control"], revalidate);

    const original = await previewRequest("");
    const etag = etagFor(original.body);
    assert.equal(original.status, 200);
    assert.equal(original.headers.etag, etag);
    const gzip = { "Accept-Encoding": "gzip" };
    const compressed = await previewRequest("", { headers: gzip });
    assert.equal(compressed.headers["content-encoding"], "gzip");
    assert.equal(compressed.headers.etag, etag);
    assert.deepEqual(gunzipSync(compressed.body), original.body);
    const head = await previewRequest("", { headers: gzip, method: "HEAD" });
    assert.equal(head.headers["content-encoding"], "gzip");
    assert.equal(head.headers["content-length"], String(compressed.body.length));
    for (const [method, condition] of [["GET", etag], ["HEAD", `W/"other, tag", ${etag.slice(2)}`], ["GET", "*"]]) {
      const result = await previewRequest("", { method, headers: { ...gzip, "If-None-Match": condition } });
      assert.equal(result.status, 304);
      assert.equal(result.body.length, 0);
      assert.equal(result.headers.etag, etag);
      assert.equal(result.headers["cache-control"], revalidate);
      assert.equal(result.headers.vary, "Accept-Encoding");
      assert.equal(result.headers["content-encoding"], undefined);
    }
    let compressedJson = 0;
    for (const [file, cacheControl] of Object.entries(files).filter(([file]) => file.endsWith(".json"))) {
      const bytes = await readFile(join(output, file));
      const tag = etagFor(bytes);
      for (const acceptEncoding of ["gzip", "identity"]) {
        const headers = { "Accept-Encoding": acceptEncoding };
        const get = await previewRequest(file, { headers });
        const head = await previewRequest(file, { headers, method: "HEAD" });
        const encoding = acceptEncoding === "gzip" && bytes.length > 512 ? "gzip" : undefined;
        if (encoding) compressedJson++;
        for (const response of [get, head]) {
          assert.equal(response.status, 200, file);
          assert.equal(response.headers["content-type"], "application/json; charset=utf-8", file);
          assert.equal(response.headers["content-encoding"], encoding, file);
          assert.equal(response.headers["content-length"], String(get.body.length), file);
          assert.equal(response.headers["cache-control"], cacheControl, file);
          assert.equal(response.headers.vary, "Accept-Encoding", file);
          assert.equal(response.headers.etag, tag, file);
        }
        assert.deepEqual(encoding ? gunzipSync(get.body) : get.body, bytes, file);
        assert.equal(head.body.length, 0, file);
        const unchanged = await previewRequest(file, { headers: { ...headers, "If-None-Match": tag } });
        assert.equal(unchanged.status, 304, file);
        assert.equal(unchanged.headers.etag, tag, file);
        assert.equal(unchanged.headers["cache-control"], cacheControl, file);
        assert.equal(unchanged.headers.vary, "Accept-Encoding", file);
        assert.equal(unchanged.body.length, 0, file);
      }
    }
    assert.ok(compressedJson > 0, "Expected a search JSON response to use gzip transfer encoding");
    const changed = Buffer.from(original.body);
    changed[0] ^= 1;
    await writeFile(join(output, "index.html"), changed);
    const fresh = await previewRequest("", { headers: { "If-None-Match": etag } });
    assert.equal(fresh.status, 200);
    assert.equal(fresh.headers.etag, etagFor(changed));
    assert.deepEqual(fresh.body, changed);

    for (const file of ["_headers", "/%5fheaders", "404.html", "media.html", "widget.html", "chatgpt/cache.html", "list/chatgpt-1.html", "search/manifest.json.gz", "search/title-0000000000000000.json", `attachments/${"0".repeat(64)}.png`]) {
      const result = await previewRequest(file, { headers: { "If-None-Match": "*" } });
      assert.equal(result.status, 404, file);
      assert.equal(result.headers["cache-control"], revalidate, file);
    }
  } finally {
    preview.kill();
    await exit;
  }
});
