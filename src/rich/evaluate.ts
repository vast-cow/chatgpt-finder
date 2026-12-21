import type { RootContent } from "mdast";
import { define, evaluate } from "./expression.ts";
import { eachPattern } from "./template.ts";
import type { ChatExpression, ChatNode, ChatTag } from "./syntax.ts";

// Keep paragraph boundaries in inline templates, while allowing a block
// component embedded in a paragraph to become its own sibling.
function splitParagraph(node: Extract<RootContent, { type: "paragraph" }>): RootContent[] {
  const result: RootContent[] = [];
  let children: typeof node.children = [];
  function flush() {
    if (children.some((child) => child.type !== "text" || child.value.trim())) result.push({ ...node, children });
    children = [];
  }
  for (const child of node.children) {
    if ("block" in child && child.block) {
      flush();
      result.push(child);
    } else children.push(child);
  }
  flush();
  return result;
}

export function materializeTree(nodes: RootContent[], dynamicBlocks: ReadonlySet<ChatTag>, consumed: ReadonlySet<ChatExpression>) {
  let remaining = 12_000;
  function visit(nodes: RootContent[], scope: Map<string, unknown>, phrasing = false): RootContent[] {
    const output: RootContent[] = [];
    const append = (nodes: RootContent[]) => {
      for (const node of nodes) {
        if (phrasing && node.type === "paragraph") output.push(...node.children);
        else output.push(node);
      }
    };
    for (const node of nodes) {
      if (--remaining < 0) break;
      if (node.type === "chatExpression") {
        try {
          if (node.name === "body") define(node.value, scope);
          else output.push({ ...node, result: evaluate(node.value, scope) });
        } catch {
          if (!consumed.has(node)) output.push({ ...node, failed: true });
        }
      } else if (node.type === "chatControl") {
        try {
          if (node.incomplete) throw new SyntaxError("Incomplete template");
          if (node.name === "if") {
            append(visit(evaluate(node.value, scope) ? node.children : node.fallback, new Map(scope), phrasing));
          } else {
            const binding = eachPattern(node.value);
            const values = binding && evaluate(binding.expression, scope);
            if (!binding || !Array.isArray(values)) throw new SyntaxError("Expected an array in each block");
            for (const [index, value] of values.slice(0, 500).entries()) {
              const iterator = new Map(scope).set(binding.name, value);
              if (binding.index) iterator.set(binding.index, index);
              append(visit(node.children, iterator, phrasing));
            }
          }
        } catch {
          output.push(node);
          append(visit(node.children, new Map(scope), phrasing));
        }
      } else if (node.type === "chatTag") {
        const resolved = Object.fromEntries(Object.entries(node.attributes).map(([key, value]) => {
          try { return [key, typeof value === "object" ? evaluate(value.expression, scope) : value]; }
          catch { return [key, undefined]; }
        }));
        const copy = { ...node, resolved, children: visit(node.children, new Map(scope)) };
        if (dynamicBlocks.has(node)) copy.block = true;
        output.push(copy);
      } else if ("children" in node) {
        const inline = ["paragraph", "heading", "emphasis", "strong", "delete", "link", "linkReference", "tableCell"].includes(node.type);
        const copy = { ...node, children: visit(node.children, scope, inline) } as typeof node;
        if (copy.type === "paragraph" && !phrasing) output.push(...splitParagraph(copy));
        else output.push(copy);
      } else output.push(node);
    }
    return output;
  }
  return visit(nodes, new Map());
}

export function visitChat(nodes: RootContent[], next: (node: ChatNode) => void) {
  for (const node of nodes) {
    if (node.type === "chatTag" || node.type === "chatToken" || node.type === "chatExpression" || node.type === "chatControl") next(node);
    if ("children" in node) visitChat(node.children, next);
    if (node.type === "chatControl") visitChat(node.fallback, next);
  }
}
