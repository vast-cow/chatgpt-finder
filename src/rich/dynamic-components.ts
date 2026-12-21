import type { RootContent } from "mdast";
import { define, evaluate } from "./expression.ts";
import type { ChatExpression, ChatTag } from "./syntax.ts";
import { eachPattern } from "./template.ts";
import { controlTags } from "./widget-tags.ts";

function isDynamic(node: RootContent, scope: Map<string, unknown>): boolean {
  switch (node.type) {
    case "chatExpression":
      try {
        if (node.name === "body") define(node.value, scope);
        else evaluate(node.value, scope);
        return false;
      } catch { return true; }
    case "chatTag": {
      if (node.incomplete || node.name === "legacyQuote") return false;
      if (controlTags.has(node.name) || ["AppBlock", "script"].includes(node.name)) return true;
      for (const [key, value] of Object.entries(node.attributes)) {
        if (typeof value !== "object") continue;
        if (/^on[A-Z]/.test(key)) return true;
        try { evaluate(value.expression, scope); } catch { return true; }
      }
      return node.children.some((child) => isDynamic(child, scope));
    }
    case "chatControl":
      if (node.incomplete) return false;
      try {
        if (node.name === "if") {
          evaluate(node.value, scope);
          return [...node.children, ...node.fallback].some((child) => isDynamic(child, new Map(scope)));
        }
        const binding = eachPattern(node.value);
        const values = binding && evaluate(binding.expression, scope);
        if (!binding || !Array.isArray(values)) return true;
        const next = new Map(scope).set(binding.name, values[0]);
        if (binding.index) next.set(binding.index, 0);
        return values.length > 0 && node.children.some((child) => isDynamic(child, next));
      } catch { return true; }
    default:
      return "children" in node && node.children.some((child) => isDynamic(child, scope));
  }
}

function incomplete(node: RootContent): boolean {
  if ((node.type === "chatTag" || node.type === "chatControl") && node.incomplete) return true;
  if (node.type === "chatControl" && node.fallback.some(incomplete)) return true;
  return "children" in node && node.children.some(incomplete);
}

// Dynamic components occupy a block in the archived fallback text. Classify
// their boundaries so adjacent Markdown keeps the same word spacing.
export function classifyDynamicComponents(nodes: RootContent[]) {
  const blocks = new Set<ChatTag>();
  const consumed = new Set<ChatExpression>();
  function scan(children: RootContent[]) {
    let definitions: ChatExpression[] = [];
    const scope = new Map<string, unknown>();
    const siblings = children.flatMap((node): RootContent[] => node.type === "paragraph" && node.children.every((child) =>
      child.type === "chatTag" || child.type === "chatExpression" && child.name === "body" ||
      child.type === "text" && !child.value.trim()) ? node.children : [node]);
    for (const node of siblings) {
      if (node.type === "chatExpression" && node.name === "body") {
        definitions.push(node);
        isDynamic(node, scope);
      } else if (node.type === "chatTag") {
        if (!incomplete(node) && (definitions.some((item) => isDynamic(item, new Map(scope))) ||
            isDynamic(node, new Map(scope)))) {
          blocks.add(node);
          definitions.forEach((definition) => consumed.add(definition));
        }
        definitions = [];
      } else {
        if ("children" in node && node.type !== "chatControl") scan(node.children);
        if (node.type !== "text" || node.value.trim()) {
          definitions = [];
          scope.clear();
        }
      }
    }
  }
  scan(nodes);
  return { blocks, consumed };
}
