import type { Conversation, Message } from "./types.ts";
import { restoreMedia } from "../rich/media.ts";
import { restoreReferences } from "../rich/references.ts";
import type { SourceRef } from "../rich/references.ts";
import { dateString, requireId } from "./types.ts";

export interface Part {
  content_type?: string;
  asset_pointer?: string;
  audio_asset_pointer?: Part;
  frames_asset_pointers?: Part[];
  video_container_asset_pointer?: Part;
  text?: string;
}

interface RawMessage {
  id?: string;
  author?: { role?: string };
  create_time?: number;
  content?: { content_type?: string; parts?: (string | Part)[] };
  metadata?: {
    is_visually_hidden_from_conversation?: boolean;
    is_hidden?: boolean;
    is_user_system_message?: boolean;
    content_references?: SourceRef[];
    citations?: SourceRef[];
    search_result_groups?: { entries?: SourceRef[] }[];
    attachments?: unknown[];
  };
}

interface Node { parent?: string | null; message?: RawMessage | null }

interface RawConversation {
  id?: string;
  conversation_id?: string;
  title?: string;
  current_node?: string;
  mapping?: Record<string, Node>;
  create_time?: number;
  update_time?: number;
}

function hasAsset(part: Part): boolean {
  return Boolean(part.asset_pointer) || [part.audio_asset_pointer, part.video_container_asset_pointer,
    ...(part.frames_asset_pointers ?? [])].some((nested) => nested && typeof nested === "object" && hasAsset(nested));
}

function restoreMessage(raw: RawMessage, hasLibraryAsset: () => boolean): Message | undefined {
  const role = raw.author?.role;
  const type = raw.content?.content_type;
  const meta = raw.metadata;
  if ((role !== "user" && role !== "assistant") ||
      (type !== "text" && type !== "multimodal_text") ||
      meta?.is_visually_hidden_from_conversation || meta?.is_hidden || meta?.is_user_system_message) return;
  const references = [...(meta?.content_references ?? []), ...(meta?.citations ?? [])];
  const parts = raw.content?.parts ?? [];
  const markdown = parts.flatMap((part) => {
    if (typeof part === "string") return [part];
    return part?.content_type === "audio_transcription" && part.text ? [part.text] : [];
  }).join("\n\n");

  // Attachment-only turns still contribute their place in the conversation and their timestamp.
  if (!markdown.trim() && !meta?.attachments?.length &&
      !parts.some((part) => part && typeof part === "object" && hasAsset(part)) &&
      !references.some((ref) => ref.type === "file" ||
        ref.asset_pointer_links?.some((part) => typeof part === "string" || part && hasAsset(part))) &&
      !hasLibraryAsset()) return;
  const media = role === "assistant" && /[<]/.test(markdown) ? restoreMedia(references) : undefined;
  return {
    role, markdown, date: dateString(raw.create_time),
    references: role === "assistant" ? restoreReferences(markdown, references,
      (meta?.search_result_groups ?? []).flatMap((group) => group.entries ?? [])) : undefined,
    media: media?.length ? media : undefined,
  };
}

export function restoreChatGPT(input: unknown, libraryAssetMessages?: ReadonlySet<string>): Conversation {
  const raw = input as RawConversation;
  const id = requireId(raw?.conversation_id ?? raw?.id);
  const mapping = raw.mapping;
  if (!mapping || typeof mapping !== "object" || Array.isArray(mapping) ||
      !raw.current_node || !Object.hasOwn(mapping, raw.current_node)) {
    throw new Error(`Invalid ChatGPT mapping or current_node for ${id}.`);
  }
  // Parent links are authoritative. Some exports omit children even when descendants exist.
  const children = new Map<string | null, string[]>();
  for (const [key, node] of Object.entries(mapping)) {
    const parent = node.parent ?? null;
    if (parent !== null && !Object.hasOwn(mapping, parent)) throw new Error(`Missing parent in ChatGPT conversation ${id}.`);
    const group = children.get(parent) ?? [];
    group.push(key);
    children.set(parent, group);
  }
  const stack = children.get(null)?.slice() ?? [];
  let visited = 0;
  while (stack.length) {
    const key = stack.pop()!;
    const { message } = mapping[key];
    if (message !== undefined && message !== null && typeof message !== "object") {
      throw new Error(`Invalid message in ChatGPT conversation ${id}.`);
    }
    visited++;
    for (const child of children.get(key) ?? []) stack.push(child);
  }
  if (visited !== Object.keys(mapping).length) throw new Error(`Cyclic ChatGPT mapping for ${id}.`);

  const messages: Message[] = [];
  for (let key: string | null | undefined = raw.current_node; key; key = mapping[key].parent) {
    const node: Node = mapping[key];
    if (!node.message) continue;
    const messageId = node.message.id ?? key;
    const message = restoreMessage(node.message, () => Boolean(libraryAssetMessages?.has(JSON.stringify([id, messageId]))));
    if (message) messages.push(message);
  }
  return {
    id, title: typeof raw.title === "string" && raw.title.trim() ? raw.title : "",
    created: dateString(raw.create_time), updated: dateString(raw.update_time),
    messages: messages.reverse(),
  };
}
