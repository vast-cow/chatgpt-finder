import type { Reference } from "../archive/types.ts";

export interface SourceRef {
  asset_pointer_links?: (string | import("../archive/chatgpt.ts").Part)[];
  type?: string;
  url?: string;
  id?: string;
  ref?: string;
  ref_id?: string;
  library_file_id?: string;
  cloud_doc_url?: string;
  alt?: string;
  refs?: (string | { turn_index?: number; ref_type?: string; ref_index?: number })[];
  items?: SourceRef[];
  fallback_items?: SourceRef[];
  sources?: SourceRef[];
  start_idx?: number;
  end_idx?: number;
  matched_text?: string;
}

const referenceKey = (value: NonNullable<SourceRef["refs"]>[number]) => typeof value === "string" ? value :
  value?.turn_index !== undefined && value.ref_type && value.ref_index !== undefined
    ? `turn${value.turn_index}${value.ref_type}${value.ref_index}` : undefined;

export function webUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return url.href;
  } catch { /* Ignore malformed URLs. */ }
}

export function restoreReferences(text: string, sources: SourceRef[], entries: SourceRef[]): Reference[] {
  const references: Reference[] = [];
  const byDestination = new Map<string, Reference>();
  function visit(source: SourceRef, inherited: string[] = [], depth = 0) {
    if (!source || source.type === "hidden" || depth > 8) return;
    const marker = source.matched_text ?? (Number.isInteger(source.start_idx) && Number.isInteger(source.end_idx)
      ? text.slice(source.start_idx, source.end_idx) : "");
    const match = typeof marker === "string" && /^(?:(?:cite|filecite)[^]+|<(?:Cite|FileCite)\b[^>]*>)$/.test(marker)
      ? [marker] : [];
    const keys = [...inherited, ...match, source.ref, source.ref_id,
      ...(Array.isArray(source.refs) ? source.refs.map(referenceKey) : [])].filter((key): key is string => Boolean(key));
    const fromAlt = typeof source.alt === "string" && source.alt.match(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/);
    const url = webUrl(source.url ?? source.cloud_doc_url ?? (fromAlt ? fromAlt[2] : undefined));
    const fileId = source.type === "file" && (source.id ?? source.library_file_id);
    if (url || typeof fileId === "string") {
      const destination = url ?? `file:${fileId}`;
      const known = byDestination.get(destination);
      const ref = known ?? { url, keys: [] };
      ref.keys = [...new Set([...ref.keys, ...keys, ...(typeof fileId === "string" ? [fileId] : [])])];
      if (!known) {
        byDestination.set(destination, ref);
        references.push(ref);
      }
    }
    for (const field of [source.items, source.fallback_items, source.sources]) {
      if (Array.isArray(field)) for (const item of field) visit(item, keys, depth + 1);
    }
  }
  for (const source of sources) visit(source);
  // Search groups often omit reference IDs. A position in a domain-grouped array
  // cannot identify a turn's result index.
  for (const entry of entries) if (entry?.ref || entry?.ref_id || entry?.refs?.length) visit(entry);
  return references;
}
