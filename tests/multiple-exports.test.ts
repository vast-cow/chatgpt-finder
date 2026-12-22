import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { search } from "../site.config.ts";
import { pathSegment } from "../src/archive/types.ts";
import { collectShardPostings, intersectPostings, restoreIndex } from "../src/search/engine.ts";
import type { ConversationDetails, SearchManifest } from "../src/search/types.ts";
import { chatRecord, createBuildFixture } from "./build-fixture.ts";

const browserConfig = { ...search, browsers: { chrome: false, chromium: true, firefox: false, webkitgtk: false } };
const url = (id: string) => "https://chatgpt.com/c/" + encodeURIComponent(id);

async function writeExport(directory: string, batches: ReturnType<typeof chatRecord>[][], extra: Record<string, string> = {}) {
  await mkdir(directory, { recursive: true });
  const files: string[] = [];
  for (const [index, records] of batches.entries()) {
    // Put the splits in a different order from their names.
    const name = `chat-${batches.length - index}.json`;
    files.push(name);
    await writeFile(join(directory, name), JSON.stringify(records));
  }
  const logical: Record<string, { files: string[] }> = { "conversations.json": { files } };
  for (const [name, contents] of Object.entries(extra)) {
    logical[name] = { files: [name] };
    await writeFile(join(directory, name), contents);
  }
  await writeFile(join(directory, "export_manifest.json"), JSON.stringify({ logical_files: logical }));
}

async function emptyFixture(t: TestContext) {
  const fixture = await createBuildFixture(t);
  await Promise.all([rm(fixture.chatgpt, { recursive: true }), rm(fixture.codex, { recursive: true }),
    fixture.configure(browserConfig, "/private/exports/")]);
  return fixture;
}

async function builtSearch(output: string) {
  const directory = join(output, "search");
  const manifest: SearchManifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
  const details: ConversationDetails[] = (await Promise.all(manifest.details.map(async (file) =>
    JSON.parse(await readFile(join(directory, file), "utf8"))))).flat();
  return {
    details,
    async searchFor(term: string) {
      const postings = await collectShardPostings(manifest, async (kind, { file }) =>
        restoreIndex<number>(kind, await readFile(join(directory, file), "utf8")), [term], ["title", "text"]);
      return intersectPostings(postings).map(({ id }) => details[id].url).sort();
    },
  };
}

test("discovery accepts manifest-owned directories and protects output from missing or invalid ChatGPT input", async (t) => {
  const { archive, directory, output, buildArchive } = await emptyFixture(t);
  const unrelated = join(directory, "outside");
  const record = chatRecord("conventional", "Conventional", "Expected input");
  await writeExport(unrelated, [[record]]);
  await symlink(unrelated, join(archive, "linked"), "dir");
  await writeFile(join(archive, "readme.txt"), "Unrelated file");
  function failsWith(pattern: RegExp) {
    const result = buildArchive();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, pattern);
  }
  failsWith(/No archive exports found/);
  const child = join(archive, "child");
  await writeExport(join(child, "nested"), [[record]]);
  failsWith(/Could not open archive export "child"/);
  await writeFile(join(child, "export_manifest.json"), '{"logical_files":{"conversations.json":{"files":[null]}}}');
  failsWith(/Invalid manifest entry for conversations\.json/);
  await rm(child, { recursive: true });

  const sites = join(archive, "sites");
  await writeExport(sites, [[chatRecord("site-only", "Sites", "Excluded from conversations")]]);
  const sitesManifest = await readFile(join(sites, "export_manifest.json"), "utf8");
  const owned = { "sites/export_manifest.json": sitesManifest, "codex.json": "{ignored even if malformed" };
  await writeExport(archive, [[record]], owned);
  const built = buildArchive();
  assert.equal(built.status, 0, built.stdout + built.stderr);
  assert.deepEqual((await builtSearch(output)).details.map(({ url }) => url), [url("conventional")]);
  const index = join(output, "index.html");
  assert.match(await readFile(index, "utf8"), /"\/private\/exports\/assets\/site\.js"/);
  const searchPath = join(output, "search/manifest.json");
  const before = await Promise.all([readFile(index), readFile(searchPath)]);
  await writeExport(child, [[record]]);
  failsWith(/Cannot mix a direct archive export with child input directory "child"/);
  await rm(child, { recursive: true });
  await writeExport(archive, [[record, record]], owned);
  failsWith(/Duplicate conversation ID conventional/);
  await writeExport(archive, [], owned);
  failsWith(/No ChatGPT conversation files \(conversations\.json\)/);
  assert.deepEqual(await Promise.all([readFile(index), readFile(searchPath)]), before);
  assert.equal(await readFile(join(archive, "codex.json"), "utf8"), owned["codex.json"]);
  assert.equal(await readFile(join(sites, "export_manifest.json"), "utf8"), sitesManifest);
  assert.deepEqual((await readdir(output)).sort(), ["_headers", "assets", "index.html", "search"]);
});

test("multiple exports search all duplicate copies and use only original IDs in ChatGPT links", { timeout: 120_000 }, async (t) => {
  const { archive, cache, output, buildArchive } = await emptyFixture(t);
  const high = join(archive, "仕事 export");
  const middle = join(archive, "z personal");
  const low = join(archive, "2026-12-19");
  const identical = chatRecord("identical", "Identical copy", "Identicalneedle");
  const encoded = chatRecord("日本語/id", "Encoded ID", "Encodedneedle");
  const literal = chatRecord("shared~2", "Literal suffix ID", "Literalneedle");
  const shared = (needle: string) => chatRecord("shared", "Shared ChatGPT", needle);
  await writeExport(high, [[shared("Upperneedle"), literal], [encoded, identical]], {
    "file-shared.dat": "Ignored attachment", "codex.json": '{"ignored":"codexneedle"}',
  });
  await writeExport(middle, [[shared("Middleneedle"), identical, encoded]]);
  await writeExport(low, [[shared("Lowerneedle")]]);
  await writeExport(join(archive, "codex-only"), [], { "codex.json": "[]" });

  function build(...patterns: RegExp[]) {
    const result = buildArchive();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    for (const pattern of patterns) assert.match(result.stdout, pattern);
  }
  const entries = (ids: string[]) => ids.map((id) => createHash("sha256").update("chatgpt/" + id).digest("hex") + ".json").sort();
  build(/Built 8 ChatGPT conversations/);
  build(/Search segmentation chromium .*: 8 cached, 0 to segment/, /Search segmentation icu4x .*: 8 cached, 0 to segment/);
  const result = await builtSearch(output);
  assert.deepEqual(result.details.map(({ url }) => url), [
    "shared", "shared~2", encoded.id, "identical", "shared", "identical", encoded.id, "shared",
  ].map(url).reverse());
  for (const term of ["upperneedle", "middleneedle", "lowerneedle"]) assert.deepEqual(await result.searchFor(term), [url("shared")]);
  assert.deepEqual(await result.searchFor("identicalneedle"), [url("identical"), url("identical")]);
  assert.deepEqual(await result.searchFor("encodedneedle"), [url(encoded.id), url(encoded.id)]);
  assert.deepEqual(await result.searchFor("literalneedle"), [url(literal.id)]);
  assert.deepEqual(await result.searchFor("codexneedle"), []);
  assert.deepEqual((await readdir(output)).sort(), ["_headers", "assets", "index.html", "search"]);

  await rm(high, { recursive: true });
  build(/Built 4 ChatGPT conversations/);
  const remaining = await builtSearch(output);
  assert.deepEqual(await remaining.searchFor("upperneedle"), []);
  assert.deepEqual(await remaining.searchFor("middleneedle"), [url("shared")]);
  assert.deepEqual(await remaining.searchFor("lowerneedle"), [url("shared")]);
  assert.deepEqual((await readdir(join(cache, "search"))).sort(), ["chromium", "icu4x"]);
  for (const name of ["chromium", "icu4x"]) {
    assert.deepEqual((await readdir(join(cache, "search", name))).sort(), entries([
      "shared", "shared~2", "identical", pathSegment(encoded.id),
    ]));
  }
  assert.deepEqual((await readdir(cache)).sort(), ["search"]);
});
