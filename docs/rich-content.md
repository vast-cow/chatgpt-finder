# Searchable rich content in ChatGPT exports

Finder extracts text from user and assistant turns on the conversation path selected at export time. The index includes standard Markdown, including headings, inline code, table cells, link labels, and image descriptions. Markdown code fences and ChatGPT `CodeBlock` content are in the optional code index. Formulas and Mermaid fence contents are excluded.

A micromark extension recognizes ChatGPT assistant syntax and produces mdast nodes for layout, writing blocks, citations, legacy quotes and media markers, and template expressions. Writing subjects and component titles can contribute headings. Layout and table labels, readable SVG text, chart labels, and media descriptions can contribute searchable text. Internal citation identifiers and script bodies are excluded.

Nested components preserve Markdown structure across blank lines. Fences, indentation, inline code, math, and escapes keep their normal interpretation. Incomplete components leave surrounding Markdown available to search.

The build evaluates a limited expression grammar to recover static labels and text. It supports literal values, local declarations, property reads, selected numeric and string operations, conditions, and repetitions. It uses labels and descriptions already present in media metadata. The published site contains search indexes and result details. Use the conversation link to view the original messages in ChatGPT.
