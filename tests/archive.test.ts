import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { search, siteBase } from "../site.config.ts";
import { combineSegmentations, createUnsplitIndex, splitIndex } from "../src/search/build.ts";
import { collectPostings, collectShardPostings, intersectPostings, restoreIndex } from "../src/search/engine.ts";
import { collectSegmentations } from "../src/search/segmentation.ts";
import { searchKinds, searchManifestVersion, searchPageSize } from "../src/search/types.ts";
import type { ConversationDetails, SearchManifest, SegmentedDocument } from "../src/search/types.ts";
import { rankSearchResults } from "../src/client/search-results.ts";
import { checkBrowserSearch } from "./browser-search.ts";
import { createBuildFixture, readGzip } from "./build-fixture.ts";
import { extractConversation } from "../src/build/extract.ts";
import { restoreChatGPT } from "../src/archive/chatgpt.ts";

function searchDocument(id: string, fields: Partial<SegmentedDocument>): SegmentedDocument {
  return { id, title: [], headings: [], description: [], body: [], code: [], ...fields };
}

test("both index layouts retain the union of four batches and maximum counts per conversation and field", () => {
  const documents = combineSegmentations([
    [searchDocument("a", { title: [["alpha", 2]], body: [["alpha", 1]] })],
    [searchDocument("a", { title: [["alpha", 1], ["beta", 3]] })],
    [searchDocument("a", { title: [["gamma", 1]], body: [["alpha", 4]] })],
    [searchDocument("a", { title: [["delta", 1], ["beta", 2]] })],
  ]);
  for (const kind of ["title", "text"] as const) {
    const unsplit = createUnsplitIndex(documents, kind).toJSON();
    const split = splitIndex(documents, kind, 200).map(({ compressed }) =>
      restoreIndex<string>(kind, gunzipSync(compressed.gzip).toString("utf8")).toJSON());
    for (const indexes of [[unsplit], split]) {
      const postings = new Map(indexes.flatMap(({ index }) => index));
      if (kind === "title") {
        assert.deepEqual(postings.get("alpha"), { 0: { 0: 2 } });
        assert.deepEqual(postings.get("beta"), { 0: { 0: 3 } });
        assert.deepEqual(postings.get("gamma"), { 0: { 0: 1 } });
      } else {
        assert.deepEqual(postings.get("alpha"), { 2: { 0: 4 } });
      }
    }
  }
});

test("split search preserves ranking, cross-index AND, and code opt-in", async () => {
  const documents = [
    searchDocument("a", { title: [["wsl", 1]], body: [["dns", 1], ["systemd", 1], ["resolved", 1]], code: [["import", 1]] }),
    searchDocument("b", { title: [["wsl2", 1]], body: [["dns", 1], ["構築", 1]] }),
    searchDocument("c", { headings: [["wsl", 1]], body: [["c", 1], ["日本語", 1]] }),
    searchDocument("d", { title: [["dns", 1]], body: [["dns", 1], ["構成", 1]], code: [["import", 1]] }),
  ];
  const title = splitIndex(documents, "title", 180);
  const text = splitIndex(documents, "text", 180);
  const code = splitIndex(documents, "code", 180);
  assert.ok(text.length > 1);
  const shards = {
    title: title.map(({ shard }) => shard), text: text.map(({ shard }) => shard), code: code.map(({ shard }) => shard),
  };
  const index = new Map([...title, ...text, ...code].map(({ shard, compressed }) =>
    [shard.file, gunzipSync(compressed.gzip).toString("utf8")]));
  const loaded: string[] = [];
  const withShards = async (terms: string[], includeCode: boolean) =>
    intersectPostings(await collectShardPostings(shards, async (kind, shard) => {
      loaded.push(kind);
      return restoreIndex<string>(kind, index.get(shard.file)!);
    }, terms, includeCode ? searchKinds : ["title", "text"]));

  assert.deepEqual(await withShards(["wsl", "dns"], false), [{ id: "a", score: 22 }]);
  assert.deepEqual(await withShards(["wsl", "import"], false), []);
  assert.ok(!loaded.includes("code"));
  assert.deepEqual(await withShards(["wsl", "dns", "imp"], true), [{ id: "a", score: 22.5 }]);
  assert.ok(loaded.includes("code"));
  assert.deepEqual(new Map((await withShards(["dns", "構"], false)).map(({ id, score }) => [id, score])),
    new Map([["b", 3], ["d", 21]]));
  const unsplit = searchKinds.map((kind) => createUnsplitIndex(documents, kind));
  for (const terms of [["dns"], ["dns", "構築"], ["c"], ["dns", "import"], ["systemd"], ["systemd", "resolved"], ["ws"]]) {
    for (const includeCode of [true, false]) {
      const actual = await withShards(terms, includeCode);
      const expected = intersectPostings(await collectPostings(terms, async () => includeCode ? unsplit : unsplit.slice(0, 2)));
      const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
      assert.deepEqual(actual.sort(byId), expected.sort(byId), terms.join(" "));
    }
  }
});

test("the fixture conversations build search only and preserve equivalent browser search rankings", { timeout: 180_000 }, async (t) => {
  const { chatgpt: input, output, work: workDirectory, build } = await createBuildFixture(t, true);
  const filenames = (await readdir(input)).sort();
  const raw = (await Promise.all(filenames.map(async (filename) =>
    JSON.parse(await readFile(join(input, filename), "utf8"))))).flat();
  const conversations = raw.map((record) => restoreChatGPT(record));
  conversations.sort((a, b) => b.updated!.localeCompare(a.updated!));
  assert.ok(conversations.length > searchPageSize, "The fixture must exercise pagination");
  const base = siteBase();
  const documents = conversations.map((conversation) => extractConversation(conversation));
  const urls = documents.map(({ meta }) => meta.url);
  const searchDocs = documents.map(({ search }) => search);
  const hash = async (filename: string) =>
    createHash("sha256").update(await readFile(join(input, filename))).digest("hex");
  const before = await Promise.all(filenames.map(hash));
  const result = build();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /Output JSON: [\d.]+ MiB before compression · [\d.]+ MiB gzip · [\d.]+% reduction\./);
  assert.deepEqual((await readdir(output)).sort(), ["_headers", "assets", "index.html", "search"]);
  assert.deepEqual(await Promise.all(filenames.map(hash)), before);
  const manifest: SearchManifest = JSON.parse(await readGzip(join(output, "search/manifest.json.gz")));
  assert.equal(manifest.version, searchManifestVersion);
  const searchFiles = [manifest.recent, ...manifest.details, ...searchKinds.flatMap((kind) => manifest[kind].map(({ file }) => file))];
  assert.deepEqual((await readdir(join(output, "search"))).sort(), ["manifest.json.gz", ...new Set(searchFiles)].sort());
  for (const file of [manifest.recent, ...manifest.details]) {
    const json = await readGzip(join(output, "search", file));
    const hash = createHash("sha256").update(json).digest("hex").slice(0, 16);
    assert.match(file, new RegExp(`^(recent|details)-${hash}\\.json\\.gz$`));
  }
  const recent: ConversationDetails[] = JSON.parse(await readGzip(join(output, "search", manifest.recent)));
  assert.deepEqual(recent.map(({ url }) => url), urls.slice(0, 20));
  const details: ConversationDetails[] = (await Promise.all(manifest.details.map(async (file) =>
    JSON.parse(await readGzip(join(output, "search", file)))))).flat();
  assert.deepEqual(details.map(({ url }) => url), urls.toReversed());
  assert.ok(details.every((document) => Object.keys(document).join() === "title,description,url"));
  const icu = await readdir(join(output, "assets/icu"));
  assert.deepEqual(icu.sort(), ["LICENSE.txt", "icu_capi.wasm", "tokenize.js"]);
  const shards = new Map();
  for (const kind of searchKinds) {
    for (const [i, shard] of manifest[kind].entries()) {
      assert.equal(shard.end, manifest[kind][i + 1]?.start ?? null);
      assert.match(shard.file, new RegExp(`^${kind}-[a-f0-9]{16}\\.json\\.gz$`));
      const gzip = await readFile(join(output, "search", shard.file));
      const json = gunzipSync(gzip).toString("utf8");
      assert.equal(shard.size, gzip.length);
      assert.deepEqual(gzip, gzipSync(json, { level: 9 }));
      const hash = createHash("sha256").update(json).digest("hex").slice(0, 16);
      assert.equal(shard.file, `${kind}-${hash}.json.gz`);
      assert.ok(shard.size <= 64 * 1024);
      shards.set(shard.file, restoreIndex(kind, json));
    }
  }
  const mixed = "ＤＮＳ Ｌｉｎｕｘ C++ .gitignore /etc/hosts --import example.com 1,234.5 日本語 ÉCOLE Σ ++ もも";
  const sample = { id: "segmentation-example", title: mixed, description: "", headings: "", body: "", code: "" };
  const batches = await collectSegmentations([...searchDocs, sample], { ...search, cache: false }, {
    cacheDirectory: join(workDirectory, "cache"), workDirectory,
  });
  const combined = combineSegmentations(batches.map((batch) => batch.slice(0, -1)))
    .map((document, index, entries) => ({ ...document, id: entries.length - 1 - index }));
  const unsplit = searchKinds.map((kind) => createUnsplitIndex(combined, kind));
  const byId = (a: { id: number }, b: { id: number }) => a.id - b.id;
  for (const [index, browser] of (await checkBrowserSearch(search, base, output, workDirectory, mixed)).entries()) {
    assert.deepEqual(batches[index].at(-1)?.title, browser.sample, browser.name);
    for (const { query, terms, includeCode, order, urls: observed } of browser.searches) {
      const actual = intersectPostings(await collectShardPostings<number>(manifest, async (_, shard) => shards.get(shard.file), terms,
        includeCode ? searchKinds : ["title", "text"]));
      const expected = intersectPostings(await collectPostings(terms, async () => includeCode ? unsplit : unsplit.slice(0, 2)));
      const titleIds = intersectPostings(await collectPostings(terms, async () => [unsplit[0]])).map(({ id }) => id);
      assert.deepEqual(actual.sort(byId), expected.sort(byId), `${browser.name}: ${query}`);
      const expectedUrls = rankSearchResults(expected, titleIds, order).slice(0, 20).map((id) => details[id].url);
      assert.deepEqual(observed, expectedUrls, `${browser.name}: ${query}, ${order}`);
    }
    t.diagnostic(`${browser.name}, 10,000 simulated conversations: ${JSON.stringify(browser.measurements)}`);
  }
});

test("archive restore preserves saved endpoints, filters private nodes, and refuses cyclic trees", () => {
  const message = (role: string, text: string, content_type = "text", hidden = false) => ({
    author: { role }, content: { content_type, parts: [text] }, metadata: { is_visually_hidden_from_conversation: hidden },
  });
  const raw = {
    id: "branch", title: "A branch", current_node: "private",
    mapping: {
      root: { parent: null },
      question: { parent: "root", message: message("user", "First question") },
      edit: { parent: "root", message: message("user", "Edited question") },
      answer: { parent: "edit", message: message("assistant", "Saved answer") },
      private: { parent: "answer", message: message("assistant", "PRIVATE", "thoughts") },
      recap: { parent: "private", message: message("assistant", "RECAP", "reasoning_recap") },
      hidden: { parent: "recap", message: message("assistant", "HIDDEN", "text", true) },
      future: { parent: "hidden", message: message("user", "Follow-up after export endpoint") },
      alternate: { parent: "question", message: message("assistant", "Alternate answer") },
    },
  };
  const conversation = restoreChatGPT(raw);
  assert.deepEqual(conversation.messages.map(({ markdown }) => markdown), ["Edited question", "Saved answer"]);
  assert.doesNotMatch(JSON.stringify(conversation), /PRIVATE|RECAP|HIDDEN/);
  assert.throws(() => restoreChatGPT({
    ...raw, mapping: { ...raw.mapping, root: { parent: "future" } },
  }), /Cyclic ChatGPT mapping/);
});
