import type { MediaResource } from "../rich/media.ts";

export interface Reference {
  url?: string;
  keys: string[];
}

export interface Message {
  role: "user" | "assistant";
  markdown: string;
  date?: string;
  references?: Reference[];
  media?: MediaResource[];
}

export interface Conversation {
  id: string;
  title: string;
  created?: string;
  updated?: string;
  messages: Message[];
}

export function dateString(value: unknown): string | undefined {
  if (typeof value !== "number" && typeof value !== "string") return;
  const date = new Date(typeof value === "number" ? value * 1000 : value);
  if (Number.isFinite(date.getTime())) return date.toISOString();
}

export function pathSegment(id: string): string {
  if (/^[a-z\d_-]+$/i.test(id)) return id;
  return "~" + Buffer.from(id, "utf8").toString("base64url");
}

export function requireId(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("Missing conversation or message ID.");
  return value;
}
