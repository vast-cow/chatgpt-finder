import type { Attachment, Conversation, Message } from "../archive/types.ts";
import { pathSegment } from "../archive/types.ts";
import { english } from "../client/labels.ts";
import { markdownSearch, titleText } from "../markdown/search.ts";
import { assistantSearch } from "../rich/search.ts";
import type { DisplayDocument, SearchDocument } from "../search/types.ts";

export function searchId(id: string) {
  return `chatgpt/${pathSegment(id)}`;
}

function excerpt(value: string) {
  const text = value.replace(/\s+/g, " ").trim();
  const chars = Array.from(text.slice(0, 360));
  return chars.length > 160 ? chars.slice(0, 159).join("") + "…" : text;
}

export function extractConversation(
  conversation: Conversation, id = searchId(conversation.id), existingAttachmentPaths: ReadonlySet<string> = new Set(),
): { meta: DisplayDocument; search: SearchDocument } {
  const { messages } = conversation;
  const selected = new Set(conversation.selected);
  const title = titleText(conversation.title || english.untitled);
  const url = `https://chatgpt.com/c/${encodeURIComponent(conversation.id)}`;
  const body: string[] = [], headings: string[] = [], code: string[] = [];
  let opening: string | undefined;
  let lastDate: string | undefined;

  function hasAttachment(message: Message, url: string) {
    if (!/^sandbox:\/|^(?:sediment|file-service):\/\//i.test(url)) return false;
    let name: string;
    try { name = decodeURIComponent(url.split(/[?#]/, 1)[0].split("/").at(-1)!); }
    catch { return false; }
    const exists = ({ path }: Attachment) => path !== undefined && existingAttachmentPaths.has(path);
    if (message.attachments.some((file) => file.name === name && exists(file))) return true;
    const attachments = messages.flatMap((item) => item.attachments).filter(exists);
    if (attachments.some((file) => file.path === name || file.path === name + ".dat")) return true;
    const paths = new Set(attachments.filter((file) => file.name === name).map((file) => file.path));
    return paths.size === 1;
  }

  for (const message of messages) {
    if (!selected.has(message.id)) continue;
    const content = message.role === "assistant"
      ? assistantSearch(message.markdown, message.media ?? [], message.references ?? [], (url) => hasAttachment(message, url))
      : markdownSearch(message.markdown);
    body.push(content.text);
    headings.push(content.headings);
    code.push(content.code);
    if (message.role === "user" && opening === undefined) opening = excerpt(content.text);
    if (message.date) lastDate = message.date;
  }
  const description = opening ?? "";
  const published = conversation.updated ?? conversation.created ?? lastDate ?? "";
  return {
    meta: { id, title, description, published, url },
    search: { id, title, description, headings: headings.join("\n"), body: body.join("\n"), code: code.join("\n") },
  };
}
