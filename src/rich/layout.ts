export const layoutTags = new Set([
  "box", "card", "row", "col", "grid", "grid-item", "text", "title", "caption", "label",
  "icon", "badge", "divider", "spacer", "list", "list-item", "table", "table-row", "table-cell",
]);

const inline = new Set(["icon", "badge", "label", "text"]);
export const layoutBlock = (name: string) => layoutTags.has(name) && !inline.has(name);
