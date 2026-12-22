import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { search } from "../site.config.ts";
import { findBrowsers } from "../src/search/browsers.ts";
import type { SearchConfig } from "../src/search/browsers.ts";
import { createUnsplitIndex, splitIndex, writeSearchData } from "../src/search/build.ts";
import { collectPostings, intersectPostings } from "../src/search/engine.ts";
import { validateSearchManifest } from "../src/search/manifest.ts";
import { collectSegmentations } from "../src/search/segmentation.ts";
import { searchManifestVersion } from "../src/search/types.ts";
import type { DisplayDocument, SearchDocument, SegmentedDocument } from "../src/search/types.ts";
import { createBuildFixture } from "./build-fixture.ts";

const disabled = { chrome: false, chromium: false, firefox: false, webkitgtk: false };
const config: SearchConfig = { browsers: disabled, timeout: 30_000, concurrency: 2, cache: true };
function writeBrowser(path: string, script: string) {
  return writeFile(path, `#!${process.execPath}
    (async () => {
      if (process.argv.includes("--version")) { console.log("Test Browser 1.0"); return; }
      ${script}
    })().catch((error) => { console.error(error); process.exitCode = 1; });
  `, { mode: 0o755 });
}

const browserRequests = `
  const url = process.argv.at(-1);
  const next = () => fetch(new URL("input", url));
  const post = (data) => fetch(new URL("result", url), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
  });
  const documentsFor = (input) => input.map(({ id }) => ({
    id, title: [["browser", 1]], description: [], headings: [], body: [], code: []
  }));
`;
const respond = browserRequests + `
  while (true) {
    const response = await next();
    if (response.status === 204) break;
    const { batch, documents } = await response.json();
    if (!(await post({ batch, documents: documentsFor(documents) })).ok) break;
  }
`;
function searchDocument(id: string, body: string): SearchDocument {
  return { id, title: "Browser Search", description: "", headings: "", body, code: "" };
}

const cacheName = (id: string) => createHash("sha256").update(id).digest("hex") + ".json";

async function interruptionFixture(t: TestContext) {
  const fixture = await createBuildFixture(t);
  const browser = join(fixture.directory, "browser");
  await fixture.configure({ ...config, browsers: { ...disabled, chrome: browser } });
  await writeBrowser(browser, respond);
  await fixture.writeChat("first", "Published text");
  const result = fixture.build();
  assert.equal(result.status, 0, result.stderr);
  const searchOutput = join(fixture.output, "search");
  const searchFiles = (await readdir(searchOutput)).sort();
  const preserved = [
    ...searchFiles.map((file) => join(searchOutput, file)),
    join(fixture.output, "index.html"),
    join(fixture.output, "_headers"),
    join(fixture.cache, "search/chrome", cacheName("chatgpt/first")),
    join(fixture.cache, "search/icu4x", cacheName("chatgpt/first")),
  ];
  const snapshot = () => Promise.all(preserved.map((path) => readFile(path)));
  const before = await snapshot();
  const assertPreserved = async () => {
    assert.deepEqual((await readdir(searchOutput)).sort(), searchFiles);
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual((await readdir(fixture.cache)).sort(), ["search"]);
  };
  return { ...fixture, browser, assertPreserved };
}

function runningBuild(t: TestContext, fixture: Awaited<ReturnType<typeof createBuildFixture>>) {
  const child = fixture.startBuild();
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const finished = once(child, "close").then(([code, signal]) => ({ code, signal, stdout, stderr }));
  t.after(async () => {
    child.kill("SIGKILL");
    await finished;
  });
  return {
    child, finished,
    async waitFor(path: string, withContents = false) {
      for (let attempt = 0; attempt < 500 && child.exitCode === null && child.signalCode === null; attempt++) {
        try {
          const contents = await readFile(path, "utf8");
          if (contents || !withContents) return contents;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await delay(20);
      }
      assert.fail(`Timed out waiting for ${path}\n${stdout}\n${stderr}`);
    },
  };
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`${signal} stops the search browser and allows the next build`, { timeout: 30_000 }, async (t) => {
    const fixture = await interruptionFixture(t);
    const { browser, directory } = fixture;
    const ready = join(directory, "searching");
    await fixture.writeChat("second", "Unpublished text");
    await writeBrowser(browser, browserRequests + `
      await (await next()).json();
      const { writeFileSync } = await import("node:fs");
      writeFileSync(${JSON.stringify(ready)}, String(process.pid));
      setTimeout(() => process.exit(1), 15_000);
    `);
    const running = runningBuild(t, fixture);
    const browserPid = Number(await running.waitFor(ready, true));
    assert.ok(Number.isSafeInteger(browserPid) && browserPid > 0);
    for (const command of ["main", "clean"]) {
      const competing = spawnSync(process.execPath, [`src/build/${command}.ts`], { cwd: directory, encoding: "utf8" });
      assert.equal(competing.status, 1, competing.error?.message ?? competing.stderr);
      assert.match(competing.stderr, /^A build or clean is already in progress\./);
    }
    assert.ok(running.child.kill(signal));
    const result = await running.finished;
    assert.equal(result.code, signal === "SIGINT" ? 130 : 143, result.stderr);
    assert.equal(result.signal, null);
    assert.equal(result.stderr.trim(), `Build interrupted by ${signal}.`);
    assert.throws(() => process.kill(browserPid, 0), { code: "ESRCH" });
    await fixture.assertPreserved();

    await writeBrowser(browser, respond);
    const rebuilt = fixture.build();
    assert.equal(rebuilt.status, 0, rebuilt.stderr);
    assert.match(rebuilt.stdout, /Built 2 ChatGPT/);
  });
}

test("a Linux build recovers the previous dist after SIGKILL during publication", {
  timeout: 30_000, skip: process.platform !== "linux",
}, async (t) => {
  const fixture = await interruptionFixture(t);
  const { directory, cache, output, browser } = fixture;
  const main = join(directory, "src/build/main.ts");
  const ready = join(directory, "previous-moved");
  const source = await readFile(main, "utf8");
  const moved = "await rename(output, previous);";
  assert.ok(source.includes(moved));
  await writeFile(main, source.replace(moved, `${moved}
    await writeFile(${JSON.stringify(ready)}, previous);
    await new Promise(() => setInterval(() => {}, 1000));`));
  await fixture.writeChat("second", "Unpublished text");
  const running = runningBuild(t, fixture);
  const backup = await running.waitFor(ready, true);
  await assert.rejects(lstat(output), { code: "ENOENT" });
  assert.ok((await lstat(backup)).isDirectory());
  assert.ok(running.child.kill("SIGKILL"));
  assert.equal((await running.finished).signal, "SIGKILL");

  await writeFile(main, source);
  await fixture.configure(config);
  const recovered = fixture.build();
  assert.equal(recovered.status, 1, recovered.stderr);
  assert.match(recovered.stderr, /All search browsers are disabled/);
  await fixture.assertPreserved();
  await assert.rejects(lstat(backup), { code: "ENOENT" });

  await fixture.configure({ ...config, browsers: { ...disabled, chrome: browser } });
  const rebuilt = fixture.build();
  assert.equal(rebuilt.status, 0, rebuilt.stderr);
  assert.match(rebuilt.stdout, /Built 2 ChatGPT/);
  assert.deepEqual((await readdir(cache)).sort(), ["search"]);
});

test("recovery leaves multiple possible backups in place for build and clean", async (t) => {
  const { directory, output, cache, build } = await createBuildFixture(t);
  const candidates = ["build-first", "build-second"].map((name) => join(cache, name, "previous"));
  for (const path of candidates) {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "index.html"), path);
  }
  for (const attempt of [build(), spawnSync(process.execPath, ["src/build/clean.ts"], { cwd: directory, encoding: "utf8" })]) {
    assert.equal(attempt.status, 1, attempt.error?.message ?? attempt.stderr);
    assert.match(attempt.stderr, /Cannot restore dist\/ because multiple previous builds are available/);
    for (const path of candidates) {
      assert.ok(attempt.stderr.includes(path));
      assert.equal(await readFile(join(path, "index.html"), "utf8"), path);
    }
    await assert.rejects(lstat(output), { code: "ENOENT" });
  }
});

test("search generations are deterministic and track metadata and index changes", async (t) => {
  const { output } = await createBuildFixture(t);
  const conversations: DisplayDocument[] = [{ id: "test", title: "Title", description: "", published: "", url: "/test.html" }];
  const documents: SegmentedDocument[] = [{
    id: "test", title: [["title", 1]], description: [], headings: [], body: [["word", 1]], code: [["code", 1]],
  }];
  const first = await writeSearchData(output, documents, conversations);
  const { generation, ...legacy } = first;
  assert.equal(legacy.version, searchManifestVersion);
  assert.equal(generation, createHash("sha256").update(JSON.stringify(legacy)).digest("hex").slice(0, 16));
  assert.deepEqual(await writeSearchData(output, documents, conversations), first);
  assert.doesNotThrow(() => validateSearchManifest(first));
  assert.throws(() => validateSearchManifest({ ...first, version: 4 }), /invalid search manifest/i);
  assert.throws(() => validateSearchManifest({ ...first, recent: first.recent + ".gz" }), /invalid search manifest/i);
  assert.throws(() => validateSearchManifest({ ...first, generation: "" }), /invalid search manifest/i);
  assert.throws(() => validateSearchManifest({ ...first, code: first.code.map((shard) => ({ ...shard, end: "z" })) }));
  assert.ok(!(await readdir(output)).some((file) => file.startsWith("documents-")));

  conversations[0].description = "New description";
  const changedMetadata = await writeSearchData(output, documents, conversations);
  assert.notEqual(first.generation, changedMetadata.generation);
  assert.notEqual(first.recent, changedMetadata.recent);
  assert.notDeepEqual(first.details, changedMetadata.details);
  assert.deepEqual(changedMetadata.text, first.text);
  assert.deepEqual(changedMetadata.code, first.code);
  documents[0].body = [["new", 1]];
  const changedIndex = await writeSearchData(output, documents, conversations);
  assert.notEqual(changedMetadata.generation, changedIndex.generation);
  assert.deepEqual(changedIndex.details, changedMetadata.details);
  assert.equal(changedIndex.recent, changedMetadata.recent);
  assert.deepEqual(JSON.parse(await readFile(join(output, "manifest.json"), "utf8")), changedIndex);
});

test("a JSON write failure preserves the published archive", async (t) => {
  const fixture = await interruptionFixture(t);
  const helper = join(fixture.directory, "src/search/build.ts");
  const source = await readFile(helper, "utf8");
  const manifestPath = "join(directory, searchManifestFile)";
  assert.ok(source.includes(manifestPath));
  await writeFile(helper, source.replace(manifestPath, 'join(directory, searchManifestFile, "blocked")'));
  await fixture.writeChat("second", "Unpublished text");
  const failed = fixture.build();
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stderr, /ENOENT.*manifest\.json[/\\]blocked/);
  await fixture.assertPreserved();
  await writeFile(helper, source);
  const rebuilt = fixture.build();
  assert.equal(rebuilt.status, 0, rebuilt.stdout + rebuilt.stderr);
  assert.match(rebuilt.stdout, /Built 2 ChatGPT/);
});

test("a search cache write failure drains the current group and preserves published output", async (t) => {
  const fixture = await interruptionFixture(t);
  const { browser, cache, directory } = fixture;
  const chrome = join(cache, "search/chrome");
  const attempted = join(directory, "attempted.json");
  await Promise.all(Array.from({ length: 6 }, (_, index) => fixture.writeChat(`new-${index}`, "New text")));
  await writeBrowser(browser, browserRequests + `
    const { createHash } = await import("node:crypto");
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { batch, documents } = await (await next()).json();
    const files = documents.map(({ id }) => createHash("sha256").update(id).digest("hex") + ".json");
    await writeFile(${JSON.stringify(attempted)}, JSON.stringify(files));
    // Block the first rename after lookup, while allowing the other writes to complete.
    await mkdir(join(${JSON.stringify(chrome)}, files[0]));
    await post({ batch, documents: documentsFor(documents) });
  `);
  const failed = fixture.build();
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stderr, /EISDIR|EEXIST|EPERM/);
  await fixture.assertPreserved();
  const files: string[] = JSON.parse(await readFile(attempted, "utf8"));
  assert.equal(files.length, 6);
  assert.ok((await lstat(join(chrome, files[0]))).isDirectory());
  assert.deepEqual((await readdir(chrome)).sort(), [cacheName("chatgpt/first"), ...files.slice(0, 4)].sort());
  for (const file of files.slice(1, 4)) assert.ok((await lstat(join(chrome, file))).isFile());

  await rm(join(chrome, files[0]), { recursive: true });
  await writeBrowser(browser, respond);
  const rebuilt = fixture.build();
  assert.equal(rebuilt.status, 0, rebuilt.stdout + rebuilt.stderr);
  assert.match(rebuilt.stdout, /Search segmentation chrome .*: 4 cached, 3 to segment/);
  assert.match(rebuilt.stdout, /Built 7 ChatGPT/);
});

test("details use fixed-size batches in ascending ID order and preserve same-date conversation order", async (t) => {
  const { output } = await createBuildFixture(t);
  const conversations: DisplayDocument[] = Array.from({ length: 65 }, (_, i) => ({
    id: `conversation-${i}`, title: `Title ${i}`, description: "", published: "2026-01-01", url: `/${i}.html`,
  }));
  const documents: SegmentedDocument[] = conversations.map(({ id }) => ({
    id, title: [["title", 1]], description: [], headings: [], body: [], code: [],
  }));
  const first = await writeSearchData(output, documents, conversations);
  const read = async (file: string) => JSON.parse(await readFile(join(output, file), "utf8"));
  const details = await Promise.all(first.details.map(read));
  assert.deepEqual(details.map((shard) => shard.length), [64, 1]);
  assert.deepEqual(details.flat().map(({ url }) => url), conversations.toReversed().map(({ url }) => url));
  assert.deepEqual((await read(first.recent)).map(({ url }: { url: string }) => url), conversations.slice(0, 20).map(({ url }) => url));

  const latest = { id: "latest", title: "Latest", description: "", published: "2026-01-02", url: "/latest.html" };
  const second = await writeSearchData(output, [...documents, { ...documents[0], id: latest.id }], [latest, ...conversations]);
  assert.equal(second.details[0], first.details[0]);
  assert.notEqual(second.details[1], first.details[1]);
  assert.equal((await read(second.recent))[0].url, latest.url);
});

test("browser configuration failures and invalid responses preserve published output", { timeout: 60_000 }, async (t) => {
  const { directory, chatgpt, writeChat, output, cache, configure, build } = await createBuildFixture(t);
  await mkdir(output);
  await Promise.all([
    writeChat("first", "DNS 設定"),
    writeChat("second", "Chrome C++ example.com"),
    writeFile(join(output, "existing.txt"), "previous output"),
  ]);
  const wrapper = join(directory, "browser");
  const detected = join(directory, "google-chrome");
  await symlink(process.execPath, detected);
  if (process.platform === "linux") {
    const flock = spawnSync("sh", ["-c", "command -v flock"], { encoding: "utf8" });
    assert.equal(flock.status, 0, flock.stderr);
    await symlink(flock.stdout.trim(), join(directory, "flock"));
  }
  const attempts = [
    { browsers: disabled, error: /all search browsers are disabled/i },
    { browsers: { ...disabled, firefox: true }, path: directory, error: /Missing search browser requirements: firefox/ },
    { browsers: { ...disabled, chrome: true, chromium: true, firefox: join(directory, "missing-firefox") },
      path: directory, error: /requirements: chromium .*firefox .*missing-firefox/ },
    { browsers: { ...disabled, webkitgtk: detected }, path: directory, error: /Xvfb \(required by webkitgtk\)/ },
    { browsers: { ...disabled, chrome: join(directory, "missing") }, error: /missing or cannot be executed/ },
    { browsers: { ...disabled, chrome: wrapper }, script: "process.exit(42);", error: /exit code 42/ },
    { browsers: { ...disabled, chrome: wrapper }, script: "setInterval(() => {}, 1000);", error: /timed out after 1000 ms/i },
    { browsers: { ...disabled, chrome: wrapper }, script: browserRequests + `
      const { batch } = await (await next()).json();
      await post({ batch, documents: [] });
    `, error: /expected segmentation for 2 conversation/i },
    { browsers: { ...disabled, chrome: wrapper }, script: browserRequests + `
      const { batch, documents } = await (await next()).json();
      await post({ batch, documents: documentsFor(documents).map((document) => ({ ...document, title: [["browser", 500]] })) });
    `, error: /token counts exceed the input length/i },
    { browsers: { ...disabled, chrome: wrapper }, script: browserRequests + `
      const { batch, documents } = await (await next()).json();
      await post({ batch, documents: documentsFor(documents).reverse() });
    `, error: /invalid segmentation document for chatgpt\/first/i },
    { browsers: { ...disabled, chrome: wrapper }, script: browserRequests + `
      const { batch, documents } = await (await next()).json();
      const [first] = documentsFor(documents);
      await post({ batch, documents: [first, first] });
    `, error: /invalid segmentation document for chatgpt\/second/i },
    { browsers: { ...disabled, chrome: wrapper }, script: browserRequests + `
      const { batch, documents } = await (await next()).json();
      await post({ batch: batch + 1, documents: documentsFor(documents) });
    `, error: /invalid segmentation response for batch 1/i },
    { browsers: { ...disabled, chrome: wrapper }, script: browserRequests + `
      const { batch, documents } = await (await next()).json();
      const result = { batch, documents: documentsFor(documents) };
      await post(result);
      await post(result);
    `, error: /unexpected search batch result/i },
  ];
  for (const { browsers, path, script, error } of attempts) {
    if (script) await writeBrowser(wrapper, script);
    const timesOut = script?.startsWith("setInterval");
    await configure({ ...config, browsers, cache: false, timeout: timesOut ? 1000 : 5000 });
    const result = build([], path);
    assert.equal(result.status, 1, result.error?.message ?? result.stdout + result.stderr);
    assert.match(result.stderr, error);
    if (browsers !== disabled) assert.match(result.stderr, /In site.config.ts/);
    assert.deepEqual(await readdir(output), ["existing.txt"]);
    assert.equal(await readFile(join(output, "existing.txt"), "utf8"), "previous output");
    assert.deepEqual((await readdir(cache).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    })), []);
  }
});

test("search cache tracks conversations and browser versions and refreshes on demand", { timeout: 120_000 }, async (t) => {
  const [first, second] = await findBrowsers(search);
  const { directory, chatgpt, writeChat, cache, configure, build: invoke } = await createBuildFixture(t);
  await Promise.all([
    writeChat("first", "DNS 設定"),
    writeChat("second", "Chrome C++ example.com"),
  ]);
  const wrapper = join(directory, "browser");
  function writeVersion(version: string) {
    // Keep the same executable path across a simulated browser update.
    return writeFile(wrapper, `#!${process.execPath}
      const args = process.argv.slice(2);
      if (args.includes("--version")) console.log("Test Browser ${version}");
      else process.execve(${JSON.stringify(first.executable)}, [${JSON.stringify(first.executable)}, ...args], process.env);
    `, { mode: 0o755 });
  }
  const browsers = { ...disabled, [first.name]: wrapper, ...(second && { [second.name]: second.executable }) };
  let includeSecond = false;
  const build = (cached: number, pending: number, secondCached = cached, secondPending = pending, args: string[] = []) => {
    const result = invoke(args);
    assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`${first.name} \\(.*\\): ${cached} cached, ${pending} to segment`));
    if (second && includeSecond) {
      assert.match(result.stdout, new RegExp(`${second.name} \\(.*\\): ${secondCached} cached, ${secondPending} to segment`));
    } else if (second) {
      assert.ok(!result.stdout.includes(`Search segmentation ${second.name} (`));
    }
  };

  await writeVersion("1.0");
  await configure({ ...config, browsers: { ...disabled, [first.name]: wrapper } });
  build(0, 2);
  if (second) {
    await configure({ ...config, browsers, concurrency: 1 });
    includeSecond = true;
    build(2, 0, 0, 2);
  }
  build(2, 0);
  await writeChat("first", "Updated 日本語");
  build(1, 1);
  await writeVersion("2.0");
  build(0, 2, 2, 0);
  const firstCache = join(cache, "search", first.name);
  const [entry] = await readdir(firstCache);
  await writeFile(join(firstCache, entry), "{");
  build(1, 1, 2, 0);
  build(0, 2, 0, 2, ["--refresh-search-cache"]);
  build(2, 0);
  const icu = join(cache, "search", "icu4x");
  assert.deepEqual((await readdir(icu)).sort(), ["first", "second"].map((id) => cacheName("chatgpt/" + id)).sort());
  const cached = JSON.parse(await readFile(join(icu, cacheName("chatgpt/first")), "utf8"));
  assert.ok(cached.document.body.some(([word]: [string]) => word === "日本語"));
  assert.match(invoke().stdout, /icu4x \(2\.2\.0\): 2 cached, 0 to segment/);
  assert.ok((await readdir(firstCache)).every((file) => file.endsWith(".json")));
});

test("cache cleanup removes obsolete hashes from known browser directories only after publication", { timeout: 60_000 }, async (t) => {
  const fixture = await createBuildFixture(t);
  const { directory, chatgpt, writeChat, cache, output } = fixture;
  const wrapper = join(directory, "browser");
  const browserConfig = { ...config, browsers: { ...disabled, chrome: wrapper } };
  const searchCache = join(cache, "search");
  await fixture.configure(browserConfig);
  await Promise.all([
    writeBrowser(wrapper, respond),
    writeChat("keep", "keep"),
    writeChat("delete", "delete"),
    writeChat("old-name", "rename"),
  ]);
  let result = fixture.build();
  assert.equal(result.status, 0, result.stderr);

  const published = await readFile(join(output, "search/manifest.json"), "utf8");
  for (const name of ["chromium", "firefox", "webkitgtk", "unknown"]) {
    const browserCache = join(searchCache, name);
    await mkdir(browserCache);
    for (const id of ["keep", "delete", "old-name"]) await writeFile(join(browserCache, cacheName("chatgpt/" + id)), id);
  }
  const chrome = join(searchCache, "chrome");
  const target = join(directory, "unrelated-target");
  const link = join(chrome, cacheName("linked"));
  const subdirectory = join(chrome, cacheName("directory"));
  await Promise.all([
    writeFile(target, "target"),
    symlink(target, link),
    mkdir(subdirectory),
    writeFile(join(chrome, "notes.json"), "notes"),
    writeFile(join(chrome, cacheName("temporary") + ".tmp"), "temporary"),
    rm(join(chatgpt, "delete.json")),
    rm(join(chatgpt, "old-name.json")),
    writeChat("new-name", "rename"),
  ]);

  await writeBrowser(wrapper, "process.exit(42);");
  result = fixture.build();
  assert.equal(result.status, 1, result.error?.message ?? result.stdout + result.stderr);
  assert.match(result.stderr, /exit code 42/);
  assert.equal(await readFile(join(output, "search/manifest.json"), "utf8"), published);
  for (const name of ["chrome", "chromium", "firefox", "webkitgtk", "icu4x"]) {
    for (const id of ["delete", "old-name"]) assert.ok(await readFile(join(searchCache, name, cacheName("chatgpt/" + id)), "utf8"));
  }
  assert.doesNotMatch(result.stdout, /Search cache cleanup/);

  await writeBrowser(wrapper, respond);
  result = fixture.build();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1 cached, 1 to segment/);
  assert.match(result.stdout, /deleted 10 obsolete file/);
  assert.deepEqual((await readdir(chrome)).sort(),
    [cacheName("chatgpt/keep"), cacheName("chatgpt/new-name"), cacheName("linked"), cacheName("directory"),
      "notes.json", cacheName("temporary") + ".tmp"].sort());
  assert.ok((await lstat(link)).isSymbolicLink());
  assert.ok((await lstat(subdirectory)).isDirectory());
  assert.equal(await readFile(target, "utf8"), "target");
  for (const name of ["chromium", "firefox", "webkitgtk"]) {
    assert.deepEqual(await readdir(join(searchCache, name)), [cacheName("chatgpt/keep")]);
    assert.equal(await readFile(join(searchCache, name, cacheName("chatgpt/keep")), "utf8"), "keep");
  }
  assert.deepEqual((await readdir(join(searchCache, "icu4x"))).sort(), [cacheName("chatgpt/keep"), cacheName("chatgpt/new-name")].sort());
  assert.equal((await readdir(join(searchCache, "unknown"))).length, 3);
});

test("disabling the search cache bypasses reads, writes and cleanup even during a forced refresh", { timeout: 60_000 }, async (t) => {
  const fixture = await createBuildFixture(t);
  const { directory, chatgpt, writeChat, cache } = fixture;
  const wrapper = join(directory, "browser");
  const searchCache = join(cache, "search");
  const chrome = join(searchCache, "chrome");
  const browserConfig = { ...config, browsers: { ...disabled, chrome: wrapper } };
  await Promise.all([
    writeBrowser(wrapper, respond),
    writeChat("keep", "keep"),
    writeChat("delete", "delete"),
  ]);

  function build(cached: number, pending: number, args: string[] = [], clean = false) {
    const result = fixture.build(args);
    assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`${cached} cached, ${pending} to segment`));
    assert.equal(result.stdout.includes("Search cache cleanup"), clean);
  }

  await fixture.configure({ ...browserConfig, cache: false });
  build(0, 2);
  await assert.rejects(lstat(searchCache), { code: "ENOENT" });
  // A file at the directory path makes any attempted cache lookup fail with ENOTDIR.
  await writeFile(searchCache, "blocking cache access");
  build(0, 2, ["--refresh-search-cache"]);
  assert.equal(await readFile(searchCache, "utf8"), "blocking cache access");
  await rm(searchCache);

  await fixture.configure(browserConfig);
  build(0, 2, [], true);
  async function snapshot() {
    return Promise.all((await readdir(chrome)).sort().map(async (file) => {
      const path = join(chrome, file);
      const { ino, mtimeNs, ctimeNs } = await lstat(path, { bigint: true });
      return { file, ino, mtimeNs, ctimeNs, contents: await readFile(path, "utf8") };
    }));
  }
  const before = await snapshot();
  assert.equal(before.length, 2);

  await fixture.configure({ ...browserConfig, cache: false });
  build(0, 2);
  build(0, 2);
  await rm(join(chatgpt, "delete.json"));
  build(0, 1);
  build(0, 1, ["--refresh-search-cache"]);
  assert.deepEqual(await snapshot(), before);

  await fixture.configure(browserConfig);
  build(1, 0, [], true);
  assert.deepEqual(await snapshot(), before.filter(({ file }) => file === cacheName("chatgpt/keep")));
});

test("batch transfers count UTF-8 JSON bytes and isolate oversized conversations", { timeout: 30_000 }, async (t) => {
  const { directory, cache, work } = await createBuildFixture(t);
  const wrapper = join(directory, "browser");
  const log = join(directory, "batches.jsonl");
  const target = 1024 * 1024;
  const first = searchDocument("first", '日本語 "\\');
  const second = searchDocument("second", "small");
  const slack = target - Buffer.byteLength(JSON.stringify({ batch: 1, documents: [first, second] }));
  // Use three-byte whitespace to exercise transfer sizes independently of word-break complexity.
  const padding = "\u3000";
  first.body += padding.repeat(Math.floor(slack / 3)) + " ".repeat(slack % 3);
  const documents = [first, second, searchDocument("third", padding.repeat(175_000)),
    searchDocument("fourth", padding.repeat(175_000)), searchDocument("oversized", padding.repeat(350_000)),
    searchDocument("last", "finish")];
  const browserConfig = { ...config, browsers: { ...disabled, chrome: wrapper } };
  const options = { cacheDirectory: join(cache, "search"), workDirectory: work };
  const observe = (haltAt: number) => browserRequests + `
    const haltAt = ${haltAt};
    const { appendFile } = await import("node:fs/promises");
    while (true) {
      const response = await next();
      if (response.status === 204) break;
      const json = await response.text();
      const { batch, documents } = JSON.parse(json);
      if (json !== JSON.stringify({ batch, documents })) throw new Error("Unexpected transfer JSON");
      await appendFile(${JSON.stringify(log)}, JSON.stringify({
        pid: process.pid, batch, ids: documents.map(({ id }) => id), bytes: Buffer.byteLength(json)
      }) + "\\n");
      if (batch === haltAt) await new Promise(() => setInterval(() => {}, 500));
      if (!(await post({ batch, documents: documentsFor(documents) })).ok) break;
    }
  `;
  await writeBrowser(wrapper, observe(0));
  const [segmented] = await collectSegmentations(documents, browserConfig, options);
  assert.deepEqual(segmented.map(({ id }) => id), documents.map(({ id }) => id));
  const batches: { pid: number; batch: number; ids: string[]; bytes: number }[] =
    (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(new Set(batches.map(({ pid }) => pid)).size, 1);
  assert.deepEqual(batches.map(({ batch }) => batch), [1, 2, 3, 4, 5]);
  assert.deepEqual(batches.map(({ ids }) => ids), [["first", "second"], ["third"], ["fourth"], ["oversized"], ["last"]]);
  assert.equal(batches[0].bytes, target);
  assert.ok(batches[1].bytes + batches[2].bytes > target);
  assert.ok(batches[3].bytes > target);
  assert.ok(batches.filter(({ batch }) => batch !== 4).every(({ bytes }) => bytes <= target));

  const chrome = join(options.cacheDirectory, "chrome");
  await rm(chrome, { recursive: true });
  await writeBrowser(wrapper, observe(2));
  await assert.rejects(
    collectSegmentations(documents, { ...browserConfig, timeout: 1_000 }, options),
    /timed out after 1000 ms/i,
  );
  const cached = await readdir(chrome);
  assert.deepEqual(cached.sort(), ["first", "second"].map(cacheName).sort());
});

test("parallel cache reads and writes preserve order across groups of mixed hits and misses", async (t) => {
  const { directory, cache, work } = await createBuildFixture(t);
  const wrapper = join(directory, "browser");
  const log = join(directory, "batches.jsonl");
  const browserConfig = { ...config, browsers: { ...disabled, chrome: wrapper } };
  const options = { cacheDirectory: cache, workDirectory: work };
  const documents = Array.from({ length: 11 }, (_, index) =>
    searchDocument(`document-${index}`, `日本語 original token${index}`));
  await writeBrowser(wrapper, browserRequests + `
    const { appendFile, stat } = await import("node:fs/promises");
    const { createHash } = await import("node:crypto");
    const { join } = await import("node:path");
    while (true) {
      const response = await next();
      if (response.status === 204) break;
      const { batch, documents } = await response.json();
      const ids = documents.map(({ id }) => id);
      await appendFile(${JSON.stringify(log)}, JSON.stringify(ids) + "\\n");
      const saved = await post({ batch, documents: documentsFor(documents) });
      if (saved.status !== 204) throw new Error("Cache save failed");
      for (const id of ids) {
        const filename = createHash("sha256").update(id).digest("hex") + ".json";
        await stat(join(${JSON.stringify(cache)}, "chrome", filename));
      }
    }
  `);
  const transferred = async () => (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const ids = documents.map(({ id }) => id);
  const cold = await collectSegmentations(documents, browserConfig, options);
  assert.deepEqual(await transferred(), [ids]);
  for (const engine of cold) assert.deepEqual(engine.map(({ id }) => id), ids);
  // Update six inputs across the read groups, with enough misses for two write groups.
  const updated = documents.map((document, index) => index % 2 ? document : { ...document, body: "changed" });
  const mixed = await collectSegmentations(updated, browserConfig, options);
  assert.deepEqual(await transferred(), [ids, ids.filter((_, index) => index % 2 === 0)]);
  for (const engine of mixed) assert.deepEqual(engine.map(({ id }) => id), ids);
  assert.deepEqual(mixed[0], cold[0]);
  for (const [index, document] of mixed[1].entries()) {
    if (index % 2) assert.deepEqual(document, cold[1][index]);
    else assert.deepEqual(document.body, [["changed", 1]]);
  }

  await writeBrowser(wrapper, "process.exit(42);");
  assert.deepEqual(await collectSegmentations(updated, browserConfig, options), mixed);
});

test("batched browser segmentation preserves index serialization and search results", { timeout: 60_000 }, async (t) => {
  const [browser] = await findBrowsers(search);
  const { cache, work } = await createBuildFixture(t);
  const browserConfig = { ...config, browsers: { ...disabled, [browser.name]: browser.executable }, cache: false };
  const options = { cacheDirectory: cache, workDirectory: work };
  const compact = [
    { ...searchDocument("alpha", "日本語 DNS"), code: "wsl --import alpha" },
    { ...searchDocument("beta", "C++ Linux"), code: "systemd-resolved" },
    searchDocument("gamma", "DNS Linux DNS"),
  ];
  const expanded = compact.map((document) => ({
    ...document, body: document.body + "\u3000".repeat(200_000),
  }));
  // The added whitespace crosses a batch boundary and cannot produce search tokens.
  const [single] = await collectSegmentations(compact, browserConfig, options);
  const [batched] = await collectSegmentations(expanded, browserConfig, options);
  assert.deepEqual(batched, single);

  const index = (entries: typeof single) => ({
    title: createUnsplitIndex(entries, "title"),
    text: createUnsplitIndex(entries, "text"),
    code: createUnsplitIndex(entries, "code"),
  });
  const singleIndex = index(single);
  const batchedIndex = index(batched);
  for (const kind of ["title", "text", "code"] as const) {
    assert.deepEqual(batchedIndex[kind].toJSON(), singleIndex[kind].toJSON());
    assert.deepEqual(splitIndex(batched, kind), splitIndex(single, kind));
  }
  for (const [terms, includeCode] of [[["dns"], false], [["linux"], false], [["import"], true]] as const) {
    const getHits = async ({ title, text, code }: typeof singleIndex) =>
      intersectPostings(await collectPostings(terms, async () => includeCode ? [title, text, code] : [title, text]));
    const expected = await getHits(singleIndex);
    assert.ok(expected.length > 0);
    assert.deepEqual(await getHits(batchedIndex), expected);
  }
});
