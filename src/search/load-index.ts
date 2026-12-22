import { restoreIndex } from "./engine.ts";
import type { SearchKind, SearchShard } from "./types.ts";

export function createIndexLoader(base: string) {
  const indexes = new Map<string, Promise<ReturnType<typeof restoreIndex<number>>>>();
  return (kind: SearchKind, shard: SearchShard, cache?: RequestCache) => {
    const url = new URL(shard.file, base).href;
    let pending = indexes.get(url);
    if (!pending) {
      pending = (async () => {
        const response = await fetch(url, { cache });
        if (!response.ok) throw new Error(`Search index request failed (${response.status})`);
        return restoreIndex(kind, await response.text());
      })().catch((error: unknown) => {
        indexes.delete(url);
        throw error;
      });
      indexes.set(url, pending);
    }
    return pending;
  };
}
