import type { Nodes, Root } from "mdast";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import type { ChatNode } from "../rich/syntax.ts";
import { blogSyntax, normalizeTree } from "./syntax.ts";

const parser = unified().use(remarkParse).use(remarkGfm).use(blogSyntax).freeze();
const titleParser = unified().use(remarkParse).freeze();

export interface SearchText {
  text: string;
  headings: string;
  code: string;
}

type NodeOutput = ReadonlyMap<ChatNode, SearchText>;

export function isChatNode(node: Nodes): node is ChatNode {
  return node.type === "chatTag" || node.type === "chatToken" || node.type === "chatExpression" || node.type === "chatControl";
}

export function* walk(node: Nodes): Generator<Nodes> {
  yield node;
  if ("children" in node && !isChatNode(node)) {
    for (const child of node.children) yield* walk(child);
  }
}

export function titleText(source: string) {
  const spans = Array.from(walk(titleParser.parse(source))).filter((node) => node.type === "inlineCode");
  let cursor = 0;
  let text = "";
  for (const span of spans) {
    const before = source.slice(cursor, span.position!.start.offset);
    text += before + span.value;
    cursor = span.position!.end.offset!;
  }
  return text + source.slice(cursor);
}

function plainText(node: Nodes, output?: NodeOutput): string {
  if (isChatNode(node)) return output?.get(node)?.text ?? "";
  if (node.type === "text" || node.type === "inlineCode") return node.value;
  if (node.type === "image" || node.type === "imageReference") return node.alt ?? "";
  if (node.type === "break" || node.type === "blogMath" || node.type === "html") return " ";
  if ("children" in node) return node.children.map((child) => plainText(child, output))
    .join("depth" in node || ["paragraph", "tableCell", "emphasis", "strong", "delete", "link", "linkReference"].includes(node.type) ? "" : " ");
  return "";
}

export function markdownSearch(source: string): SearchText {
  if (!source.trim()) return { text: source, headings: "", code: "" };
  const tree = parser.parse(source);
  normalizeTree(tree);
  return treeSearch(tree);
}

export function treeSearch(tree: Root, output?: NodeOutput): SearchText {
  const headings: string[] = [];
  const code: string[] = [];
  for (const node of walk(tree)) {
    if (isChatNode(node)) {
      const content = output?.get(node);
      if (content?.headings) headings.push(content.headings);
      if (content?.code) code.push(content.code);
    }
    if (node.type === "heading") {
      const heading = plainText(node, output).trim();
      if (heading) headings.push(heading);
    }
    if (node.type === "code" && node.lang?.toLowerCase() !== "mermaid") code.push(node.value);
  }
  return { text: plainText(tree, output), headings: headings.join("\n"), code: code.join("\n") };
}
