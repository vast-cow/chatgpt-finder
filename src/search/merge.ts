import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { combineSegmentations, hashedName, targetSize } from "./build.ts";
import type { SerializedSearchShard } from "./build.ts";
import { createIndex, fieldsFor } from "./engine.ts";
import type { IndexedDocument } from "./engine.ts";
import { searchKinds } from "./types.ts";
import type { SearchKind, SegmentedDocument } from "./types.ts";

type Posting = [document: number, field: number, count: number];
type Term = [term: string, postings: Posting[]];

export async function buildRuns(
  directory: string, inputs: string[][], positions: ReadonlyMap<string, number>, signal: AbortSignal,
) {
  const runs: Record<SearchKind, string[]> = { title: [], text: [], code: [] };
  for (const [group, inputsForGroup] of inputs.entries()) {
    signal.throwIfAborted();
    const batches: SegmentedDocument[][] = await Promise.all(inputsForGroup.map(async (path) =>
      JSON.parse(await readFile(path, "utf8"))));
    const documents = combineSegmentations(batches);
    for (const kind of searchKinds) {
      signal.throwIfAborted();
      const fields = fieldsFor(kind);
      const terms = new Map<string, Posting[]>();
      for (const doc of documents) {
        const ordinal = positions.get(doc.id);
        if (ordinal === undefined) throw new Error("Unknown conversation in search work file.");
        for (const [field, name] of fields.entries()) {
          for (const [term, count] of doc[name]) {
            let postings = terms.get(term);
            if (!postings) terms.set(term, postings = []);
            postings.push([ordinal, field, count]);
          }
        }
      }
      const path = join(directory, `run-${group}-${kind}.ndjson`);
      await writeFile(path, [...terms.keys()].sort().map((term) => JSON.stringify([term, terms.get(term)]) + "\n").join(""));
      runs[kind].push(path);
    }
  }
  return runs;
}

interface Cursor {
  row: Term;
  iterator: AsyncIterator<string>;
}

function insert(queue: Cursor[], cursor: Cursor) {
  let index = queue.length;
  queue.push(cursor);
  while (index > 0) {
    const parent = (index - 1) >> 1;
    if (queue[parent].row[0] <= cursor.row[0]) break;
    queue[index] = queue[parent];
    index = parent;
  }
  queue[index] = cursor;
}

function shift(queue: Cursor[]) {
  const first = queue[0];
  const last = queue.pop()!;
  if (queue.length) {
    let index = 0;
    for (let child = 1; child < queue.length; child = index * 2 + 1) {
      if (child + 1 < queue.length && queue[child + 1].row[0] < queue[child].row[0]) child++;
      if (last.row[0] <= queue[child].row[0]) break;
      queue[index] = queue[child];
      index = child;
    }
    queue[index] = last;
  }
  return first;
}

async function* mergeRuns(paths: string[], signal: AbortSignal): AsyncGenerator<Term> {
  signal.throwIfAborted();
  const inputs = paths.map((path) => {
    const input = createReadStream(path, { highWaterMark: 8 * 1024 });
    return { input, reader: createInterface({ input, crlfDelay: Infinity }) };
  });
  const queue: Cursor[] = [];
  try {
    const cursors = await Promise.all(inputs.map(async ({ reader }) => {
      const iterator = reader[Symbol.asyncIterator]();
      const first = await iterator.next();
      return first.done ? undefined : { row: JSON.parse(first.value) as Term, iterator };
    }));
    for (const cursor of cursors) if (cursor) insert(queue, cursor);
    while (queue.length) {
      signal.throwIfAborted();
      const term = queue[0].row[0];
      const postings: Posting[] = [];
      while (queue[0]?.row[0] === term) {
        const cursor = shift(queue);
        for (const posting of cursor.row[1]) postings.push(posting);
        const next = await cursor.iterator.next();
        if (!next.done) insert(queue, { ...cursor, row: JSON.parse(next.value) });
      }
      yield [term, postings];
    }
  } finally {
    for (const { input, reader } of inputs) {
      reader.close();
      input.destroy();
    }
  }
}

const mergeFanIn = 128;

async function consolidate(directory: string, paths: string[], kind: SearchKind, signal: AbortSignal) {
  for (let pass = 0; paths.length > mergeFanIn; pass++) {
    const next: string[] = [];
    for (let offset = 0; offset < paths.length; offset += mergeFanIn) {
      const run = join(directory, `merge-${kind}-${pass}-${offset}.ndjson`);
      let buffer = "";
      for await (const row of mergeRuns(paths.slice(offset, offset + mergeFanIn), signal)) {
        buffer += JSON.stringify(row) + "\n";
        if (buffer.length >= 256 * 1024) {
          await writeFile(run, buffer, { flag: "a" });
          buffer = "";
        }
      }
      signal.throwIfAborted();
      await writeFile(run, buffer, { flag: "a" });
      next.push(run);
    }
    paths = next;
  }
  return paths;
}

export async function* streamShards(directory: string, paths: string[], kind: SearchKind, signal: AbortSignal) {
  const fields = fieldsFor(kind);
  function* serialize(rows: Term[], end: string | null): Generator<SerializedSearchShard> {
    const documents = new Map<number, IndexedDocument<number>>();
    for (const [term, postings] of rows) {
      for (const [ordinal, field, count] of postings) {
        let document = documents.get(ordinal);
        if (!document) {
          document = { id: ordinal };
          documents.set(ordinal, document);
        }
        const tokens = document[fields[field]] ??= [];
        for (let occurrence = 0; occurrence < count; occurrence++) tokens.push(term);
      }
    }
    const json = JSON.stringify(createIndex(kind, documents.values()));
    const size = Buffer.byteLength(json);
    if (size > targetSize && rows.length > 1) {
      const middle = rows.length >> 1;
      yield* serialize(rows.slice(0, middle), rows[middle][0]);
      yield* serialize(rows.slice(middle), end);
    } else {
      yield { shard: { start: rows[0][0], end, file: hashedName(kind, json), size }, json };
    }
  }

  const runs = await consolidate(directory, paths, kind, signal);
  let rows: Term[] = [];
  let estimatedSize = 0;
  for await (const row of mergeRuns(runs, signal)) {
    if (rows.length && estimatedSize >= targetSize) {
      yield* serialize(rows, row[0]);
      rows = [];
      estimatedSize = 0;
    }
    rows.push(row);
    estimatedSize += Buffer.byteLength(row[0]) + 10 * row[1].length;
  }
  if (rows.length) yield* serialize(rows, null);
}
