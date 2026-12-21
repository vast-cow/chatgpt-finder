import type { Archive } from "./manifest.ts";
import { readRecords } from "./manifest.ts";

interface LibraryAsset {
  origination_thread_id?: string;
  origination_message_id?: string;
}

// Some attachment-only turns are identified only by their library origin.
export async function loadAssetMessageIds(archive: Archive, signal: AbortSignal) {
  const messages = new Set<string>();
  for (const file of archive.files("library_files.json")) {
    signal.throwIfAborted();
    for (const entry of await readRecords(archive, file) as LibraryAsset[]) {
      if (entry.origination_thread_id && entry.origination_message_id) {
        messages.add(JSON.stringify([entry.origination_thread_id, entry.origination_message_id]));
      }
    }
  }
  return messages;
}
