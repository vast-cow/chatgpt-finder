import assert from "node:assert/strict";
import { test } from "node:test";
import { extractConversation } from "../src/build/extract.ts";
import { restoreChatGPT } from "../src/archive/chatgpt.ts";
import type { Conversation } from "../src/archive/types.ts";

test("previews the first question and keeps distinct search fields", () => {
  const conversation: Conversation = {
    id: "a/b", title: "Try `C++`",
    messages: [
      { role: "user", markdown: "  Is **this** correct?\n\n\\(formula\\)" },
      { role: "assistant", date: "2026-01-01", markdown: [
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

test("caps the first question at 160 Unicode characters and searches media metadata", () => {
  const question = "𠮷".repeat(161);
  const conversation: Conversation = {
    id: "sample", title: "",
    messages: [
      { role: "user", markdown: question },
      { role: "assistant",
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


test("keeps the opening question and date of an attachment-only turn and searches audio transcriptions", () => {
  const record = {
    id: "audio",
    current_node: "answer",
    mapping: {
      root: { message: { id: "first", create_time: 1700000000, author: { role: "user" }, content: { content_type: "multimodal_text" } } },
      question: { parent: "root", message: {
        author: { role: "user" }, content: { content_type: "multimodal_text", parts: [
          { content_type: "audio_transcription", text: "Read aloud" },
          { content_type: "image", asset_pointer: "file-private" },
        ] },
      } },
      answer: { parent: "question", message: {
        author: { role: "assistant" }, content: { content_type: "text", parts: ["An answer"] },
      } },
    },
  };
  const { meta, search } = extractConversation(restoreChatGPT(record, new Set(['["audio","first"]'])));
  assert.equal(meta.description, "");
  assert.equal(meta.published, "2023-11-14T22:13:20.000Z");
  assert.equal(search.body, "\nRead aloud\nAn answer");
});
