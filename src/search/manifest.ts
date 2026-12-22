import { searchKinds, searchManifestVersion } from "./types.ts";
import type { SearchManifest } from "./types.ts";

export function validateSearchManifest(manifest: SearchManifest) {
  const hashedFile = (stem: string, file: unknown) =>
    typeof file === "string" && new RegExp(`^${stem}-[a-f0-9]{16}\\.json$`).test(file);
  if (manifest?.version !== searchManifestVersion || typeof manifest.generation !== "string" || !/^[a-f0-9]{16}$/.test(manifest.generation) ||
      !hashedFile("recent", manifest.recent) ||
      !Array.isArray(manifest.details) || !manifest.details.every((file) => hashedFile("details", file)) ||
      !searchKinds.every((kind) => Array.isArray(manifest[kind]) && manifest[kind].every((shard, index, shards) =>
        shard && hashedFile(kind, shard.file) && typeof shard.start === "string" &&
        Number.isSafeInteger(shard.size) && shard.size > 0 &&
        shard.end === (shards[index + 1]?.start ?? null) && (shard.end === null || shard.start < shard.end)))) {
    throw new Error("Invalid search manifest");
  }
}
