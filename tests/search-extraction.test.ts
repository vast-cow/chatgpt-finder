import assert from "node:assert/strict";
import { test } from "node:test";
import { extractConversation } from "../src/build/extract.ts";
import type { Conversation } from "../src/archive/types.ts";

test("extracts the selected path, previews the first question and keeps distinct search fields", () => {
  const conversation: Conversation = {
    id: "a/b", source: "chatgpt", title: "Try `C++`", archived: false, starred: false,
    selected: ["user", "answer"], alternatives: ["alternate"],
    messages: [
      { id: "user", role: "user", attachments: [], markdown: "  Is **this** correct?\n\n\\(formula\\)" },
      { id: "alternate", role: "assistant", attachments: [], markdown: "Alternate path" },
      { id: "answer", role: "assistant", attachments: [], date: "2026-01-01", markdown: [
        "## Heading", "", "| Tool | Result |", "| --- | --- |", "| Finder | Search |", "",
        '<WritingBlock subject="Memo">', "  Writing text", "</WritingBlock>", "",
        "<svg><title>Diagram Title</title><text>Diagram label</text></svg>", "",
        "citeinternal-ref", "", "```js", "const needle = 1;", "```", "",
        "```mermaid", "ignored diagram instructions", "```",
      ].join("\n") },
    ],
  };
  const { meta, search } = extractConversation(conversation, "duplicate~2");
  assert.deepEqual(meta, {
    id: "duplicate~2", title: "Try C++", description: "Is this correct?", published: "2026-01-01",
    url: "https://chatgpt.com/c/a%2Fb",
  });
  assert.deepEqual(search, {
    id: meta.id, title: meta.title, description: meta.description, headings: "\nHeading\nMemo",
    body: "Is this correct?  \nHeading Tool Result Finder Search Writing text Diagram Title Diagram label   ",
    code: "\nconst needle = 1;",
  });
});

test("caps the first question at 160 Unicode characters and searches media metadata and audio text", () => {
  const question = "𠮷".repeat(161);
  const conversation: Conversation = {
    id: "sample", source: "chatgpt", title: "", archived: false, starred: false,
    selected: ["user", "answer"], alternatives: [],
    messages: [
      { id: "user", role: "user", attachments: [], markdown: question },
      { id: "answer", role: "assistant", attachments: [],
        markdown: 'image_group{"query":"purple"}',
        media: [{ kind: "images", keys: [], title: "Gallery", items: [{ keys: [], query: "purple", name: "Flower", description: "Iris" }] }],
      },
    ],
  };
  const { meta, search } = extractConversation(conversation);
  assert.equal(meta.description, "𠮷".repeat(159) + "…");
  assert.equal(search.body, question + "\nGallery Flower Iris purple");
  assert.equal(search.headings, "\nGallery");
});
