import type { Root, RootContent } from "mdast";
import type { Reference } from "../archive/types.ts";
import { isChatNode, treeSearch, walk } from "../markdown/search.ts";
import type { SearchText } from "../markdown/search.ts";
import { chartSearch } from "./chart.ts";
import { materializeTree, visitChat } from "./evaluate.ts";
import { layoutTags } from "./layout.ts";
import type { Attributes } from "./markup.ts";
import { mediaSearch } from "./media.ts";
import type { MediaResource } from "./media.ts";
import { webUrl } from "./references.ts";
import { svgTags } from "./svg.ts";
import { parseAssistant } from "./syntax.ts";
import type { ChatNode, ChatTag, ChatToken } from "./syntax.ts";
import { attributesOf } from "./template.ts";
import { literal, record } from "./values.ts";
import { planWidgets } from "./widget.ts";
import { bindingTags } from "./widget-tags.ts";

const empty: SearchText = { text: "", headings: "", code: "" };
const display = (value: unknown) => typeof value === "string" || typeof value === "number" ? String(value) : "";

function attribute(attributes: Attributes, key: string) {
  return display(literal(attributes[key])).replace(/&(?:amp|quot|apos|lt|gt|#39);/g, (item) =>
    ({ "&amp;": "&", "&quot;": '"', "&apos;": "'", "&lt;": "<", "&gt;": ">", "&#39;": "'" })[item] ?? item);
}

function json(value: string): unknown {
  try { return JSON.parse(value); } catch { return undefined; }
}

function legacyLabel(node: ChatToken): string {
  const fields = node.payload.split("");
  const values = json(fields[0]);
  if (node.name === "entity" || node.name === "entity_metadata" || node.name === "genui") {
    if (Array.isArray(values)) return display(values[1]);
    if (values && typeof values === "object") {
      const data = record(values);
      return display(data.title ?? data.name ?? data.label ?? data.query);
    }
  }
  if (["url", "link_title"].includes(node.name)) return fields[0] || fields[1];
  return "";
}

const readableSvgTags = new Set(["title", "desc", "text", "tspan"]);

function svgText(node: ChatTag) {
  const text: string[] = [];
  function visit(current: RootContent, readable: boolean) {
    if (current.type === "chatTag") {
      if (current.incomplete || !svgTags.has(current.name)) return;
      for (const child of current.children) visit(child, readable || readableSvgTags.has(current.name));
    } else if ("children" in current) {
      for (const child of current.children) visit(child, readable);
    } else if (readable) {
      const value = current.type === "chatExpression" ? display(current.result) :
        current.type === "text" || current.type === "inlineCode" || current.type === "html" ? current.value : "";
      if (value.trim()) text.push(value.trim());
    }
  }
  visit(node, false);
  return text.join(" ");
}

export function assistantSearch(
  source: string, resources: MediaResource[], references: Reference[], hasAttachment: (url: string) => boolean,
): SearchText {
  const parsed = parseAssistant(source);
  const { widgets, consumed } = planWidgets(parsed.children);
  const { children } = materializeTree(parsed.children, widgets, consumed);
  const tokenCounts = new Map<string, number>();
  visitChat(parsed.children, (node) => {
    if (node.type === "chatToken") tokenCounts.set(node.name, 1 + (tokenCounts.get(node.name) ?? 0));
  });
  const media = { media: resources, uniqueToken: (name: string) => tokenCounts.get(name) === 1 };

  function extractNodes(children: RootContent[]) {
    const tree: Root = { type: "root", children };
    const output = new Map<ChatNode, SearchText>();
    for (const node of walk(tree)) {
      if (isChatNode(node)) output.set(node, extractNode(node));
    }
    return treeSearch(tree, output);
  }

  function extractNode(node: ChatNode): SearchText {
    if (node.type === "chatControl") return empty;
    if (node.type === "chatExpression") return { ...empty, text: display(node.result) };
    const external = mediaSearch(node, media);
    if (external) return { ...empty, ...external };
    if (node.type === "chatToken") {
      if (["quoteEnd", "cite", "filecite"].includes(node.name)) return empty;
      if (node.name === "genui") {
        const payload = record(json(node.payload));
        const citation = record(payload.citation ?? payload.citations ?? payload);
        if (typeof citation.ref === "string" && citation.ref ||
            Array.isArray(citation.refs) && citation.refs.some((value) => typeof value === "string")) return empty;
        const map = record(payload.map_widget);
        if (Array.isArray(map.points)) {
          const tag: ChatTag = { type: "chatTag", name: "MapWidgetV2", block: true, attributes: {}, resolved: { points: map.points },
            source: node.source, children: [] };
          const recovered = mediaSearch(tag, media);
          if (recovered) return { ...empty, ...recovered, text: [recovered.text, display(map.answer)].filter(Boolean).join(" ") };
        }
        if (typeof record(payload.math_block_widget_always_prefetch_v2).content === "string") return empty;
        const pronunciation = Object.entries(payload).find(([name]) => name.includes("pronunciation"))?.[1];
        const details = record(pronunciation ?? payload.suggest_automation);
        const summary = [details.content ?? details.source_text ?? details.label, details.pronunciation_hint]
          .filter((part): part is string => typeof part === "string").join(" · ");
        if (summary) return { ...empty, text: summary };
      }
      return { ...empty, text: legacyLabel(node) };
    }
    const { attributes, name } = node;
    if (node.incomplete || ["Cite", "FileCite", "math"].includes(name)) return empty;
    if (name === "legacyQuote") return extractNodes(node.children);
    if (name === "CodeBlock") return { ...empty, code: (node.raw ?? "").replace(/^\r?\n|\r?\n[ \t]*$/g, "") };
    if (bindingTags.has(name)) {
      if (["script", "style", "link", "img"].includes(name)) return empty;
      const attrs = attributesOf(node);
      const children = name === "AppBlock" ? empty : extractNodes(node.children);
      return { ...children, text: children.text.trim() || display(attrs.title ?? attrs.label ?? attrs.placeholder) };
    }
    if (name === "svg") return { ...empty, text: svgText(node) };
    if (name === "Chart") {
      const attrs = attributesOf(node);
      return { ...empty, ...chartSearch(attrs.content ?? attrs) };
    }
    if (layoutTags.has(name)) {
      if (["divider", "spacer", "icon"].includes(name)) return empty;
      const attrs = attributesOf(node);
      const nested = extractNodes(node.children);
      const text = nested.text.trim() || display(attrs.value ?? attrs.text ?? attrs.label);
      return { ...nested, text, headings: name === "title" ? [text, nested.headings].filter(Boolean).join("\n") : nested.headings };
    }
    const content = extractNodes(node.children);
    if (name === "WritingBlock") {
      const title = attribute(attributes, "subject") || attribute(attributes, "title");
      return { ...content, headings: [title, content.headings].filter(Boolean).join("\n") };
    }
    const title = attribute(attributes, "title") || attribute(attributes, "value") || attribute(attributes, "query");
    if (content.text || title) return { ...content, text: content.text || title };
    const id = attribute(attributes, "ref");
    const candidates = id ? references.filter((ref) => ref.keys?.includes(id)) : [];
    const rawUrl = attribute(attributes, "url");
    const url = webUrl(rawUrl) ?? (candidates.length === 1 ? candidates[0].url : undefined);
    return { ...content, text: hasAttachment(rawUrl) ? "archive.invalid" : url ? new URL(url).hostname : "" };
  }

  return extractNodes(children);
}
