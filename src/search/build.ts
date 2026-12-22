import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createIndex, fieldsFor } from "./engine.ts";
import type { IndexedDocument } from "./engine.ts";
import { detailsShardSize, searchFields, searchKinds, searchManifestFile, searchManifestVersion, searchPageSize } from "./types.ts";
import type { SearchId, DisplayDocument, SearchKind, SearchManifest, SearchShard, SegmentedDocument } from "./types.ts";

export const targetSize = 256 * 1024;
type Field = ReturnType<typeof fieldsFor>[number];
type Posting<Id> = { id: Id; field: Field; count: number };
export type SerializedSearchShard = { shard: SearchShard; json: string };

export function combineSegmentations(batches: readonly SegmentedDocument[][]): SegmentedDocument[] {
  return (batches[0] ?? []).map(({ id }, index) => {
    const combined = { id } as SegmentedDocument;
    for (const field of searchFields) {
      const counts = new Map<string, number>();
      for (const batch of batches) {
        for (const [term, count] of batch[index][field]) {
          counts.set(term, Math.max(counts.get(term) ?? 0, count));
        }
      }
      combined[field] = [...counts];
    }
    return combined;
  });
}

function vocabularyFor<Id extends SearchId>(documents: readonly SegmentedDocument<Id>[], kind: SearchKind) {
  const vocabulary = new Map<string, Posting<Id>[]>();
  for (const document of documents) {
    for (const field of fieldsFor(kind)) {
      for (const [term, count] of document[field]) {
        const posting = { id: document.id, field, count };
        const entries = vocabulary.get(term);
        if (entries) entries.push(posting);
        else vocabulary.set(term, [posting]);
      }
    }
  }
  return vocabulary;
}

function serializeSlice<Id extends SearchId>(kind: SearchKind, range: string[], vocabulary: Map<string, Posting<Id>[]>): string {
  const documents = new Map<Id, IndexedDocument<Id>>();
  for (const term of range) {
    for (const { id, field, count } of vocabulary.get(term)!) {
      let document = documents.get(id);
      if (!document) {
        document = { id };
        documents.set(id, document);
      }
      const tokens = document[field] ??= [];
      for (let occurrence = 0; occurrence < count; occurrence++) tokens.push(term);
    }
  }
  return JSON.stringify(createIndex(kind, documents.values()));
}

export function createUnsplitIndex<Id extends SearchId>(documents: readonly SegmentedDocument<Id>[], kind: SearchKind) {
  return createIndex(kind, documents.map((document) => {
    const indexed: IndexedDocument<Id> = { id: document.id };
    for (const field of fieldsFor(kind)) {
      indexed[field] = document[field].flatMap(([term, count]) => Array<string>(count).fill(term));
    }
    return indexed;
  }));
}

export function splitIndex<Id extends SearchId>(documents: readonly SegmentedDocument<Id>[], kind: SearchKind, target = targetSize) {
  if (!Number.isFinite(target) || target <= 0) throw new Error("Expected a positive shard size target");
  const vocabulary = vocabularyFor(documents, kind);
  const terms = [...vocabulary.keys()].sort();

  function measure(start: number, end: number) {
    const json = serializeSlice(kind, terms.slice(start, end), vocabulary);
    return { end, json, size: Buffer.byteLength(json) };
  }

  const chunks: SerializedSearchShard[] = [];
  let suggestedCount = 1024;
  for (let start = 0; start < terms.length;) {
    let best = measure(start, Math.min(start + suggestedCount, terms.length));
    let upper = terms.length;
    if (best.size <= target) {
      while (best.end < upper && best.size < target * 0.98) {
        const candidate = measure(start, Math.min(start + (best.end - start) * 2, upper));
        if (candidate.size > target) {
          upper = candidate.end - 1;
          break;
        }
        best = candidate;
      }
    } else if (best.end > start + 1) {
      upper = best.end - 1;
      best = measure(start, start + 1);
    }
    while (best.end < upper && best.size < target * 0.98) {
      const candidate = measure(start, Math.ceil((best.end + upper) / 2));
      if (candidate.size <= target) best = candidate;
      else upper = candidate.end - 1;
    }
    const { end, json, size } = best;
    chunks.push({
      shard: { start: terms[start], end: terms[end] ?? null, file: hashedName(kind, json), size },
      json,
    });
    suggestedCount = end - start;
    start = end;
  }
  return chunks;
}

function contentHash(json: string): string {
  return createHash("sha256").update(json).digest("hex").slice(0, 16);
}

export function hashedName(stem: string, json: string): string {
  return `${stem}-${contentHash(json)}.json`;
}

export async function writeSearchManifest(
  directory: string, display: readonly DisplayDocument[],
  shards: (kind: SearchKind) => AsyncIterable<SerializedSearchShard>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  await mkdir(directory, { recursive: true });
  async function writeDetails(stem: string, entries: readonly DisplayDocument[]) {
    signal?.throwIfAborted();
    const json = JSON.stringify(entries.map(({ title, description, url }) => ({ title, description, url })));
    const file = hashedName(stem, json);
    await writeFile(join(directory, file), json, "utf8");
    return file;
  }
  const files = {
    version: searchManifestVersion,
    recent: await writeDetails("recent", display.slice(0, searchPageSize)),
    details: [] as string[],
    title: [] as SearchShard[],
    text: [] as SearchShard[],
    code: [] as SearchShard[],
  };
  // Higher numeric IDs come first in the archive's display order.
  for (let end = display.length; end > 0; end -= detailsShardSize) {
    const entries = display.slice(Math.max(0, end - detailsShardSize), end).reverse();
    files.details.push(await writeDetails("details", entries));
  }
  for (const kind of searchKinds) {
    for await (const { shard, json } of shards(kind)) {
      signal?.throwIfAborted();
      files[kind].push(shard);
      await writeFile(join(directory, shard.file), json, "utf8");
    }
  }
  const manifest: SearchManifest = { ...files, generation: contentHash(JSON.stringify(files)) };
  signal?.throwIfAborted();
  await writeFile(join(directory, searchManifestFile), JSON.stringify(manifest), "utf8");
  return manifest;
}

export function writeSearchData(directory: string, documents: SegmentedDocument[], display: DisplayDocument[]) {
  const ids = new Map(display.map(({ id }, index) => [id, display.length - 1 - index]));
  if (ids.size !== display.length || documents.length !== display.length ||
      new Set(documents.map(({ id }) => id)).size !== ids.size) {
    throw new Error("Search indexes and details must contain the same unique conversations.");
  }
  const indexed = documents.map((document) => {
    const id = ids.get(document.id);
    if (id === undefined) throw new Error(`Missing search details for ${document.id}.`);
    return { ...document, id };
  }).sort((a, b) => a.id - b.id);
  return writeSearchManifest(directory, display, async function* (kind) { yield* splitIndex(indexed, kind); });
}
