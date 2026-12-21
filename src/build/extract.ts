import type { Conversation } from "../archive/types.ts";
import { pathSegment } from "../archive/types.ts";
import { english } from "../client/labels.ts";
import { markdownSearch, titleText } from "../markdown/search.ts";
import { assistantSearch } from "../rich/search.ts";
import type { DisplayDocument, SearchDocument } from "../search/types.ts";

// Retain the existing ChatGPT segmentation cache keys.
export function searchId(id: string) {
  return `chatgpt/${pathSegment(id)}`;
}

function excerpt(value: string) {
  const text = value.replace(/\s+/g, " ").trim();
  const chars = Array.from(text.slice(0, 360));
  return chars.length > 160 ? chars.slice(0, 159).join("") + "…" : text;
}

export function extractConversation(
  conversation: Conversation, id = searchId(conversation.id),
): { meta: DisplayDocument; search: SearchDocument } {
  const title = titleText(conversation.title || english.untitled);
  const url = `https://chatgpt.com/c/${encodeURIComponent(conversation.id)}`;
  const body: string[] = [], headings: string[] = [], code: string[] = [];
  let opening: string | undefined;
  let lastDate: string | undefined;

  for (const message of conversation.messages) {
    const content = message.role === "assistant"
      ? assistantSearch(message.markdown, message.media ?? [], message.references ?? [])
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
