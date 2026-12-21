import assert from "node:assert/strict";
import { test } from "node:test";
import { restoreChatGPT } from "../src/archive/chatgpt.ts";
import { extractConversation } from "../src/build/extract.ts";

function extractRichFixture(assistant: string, metadata: object = {}, user = "<Cite ref='user-example'/>") {
  const conversation = restoreChatGPT({
    id: "synthetic", current_node: "assistant",
    mapping: {
      user: { message: { author: { role: "user" }, content: { content_type: "text", parts: [user] } } },
      assistant: { parent: "user", message: { author: { role: "assistant" },
        content: { content_type: "text", parts: [assistant] }, metadata } },
    },
  });
  return extractConversation(conversation);
}

test("extracts links, quotes, writing and code while excluding citation identifiers", () => {
  const source = [
    'Read <Cite refs={["turn1search2", "turn1search9"]}/> and citeturn1search2.',
    '<FileCite ref_id="turn2file1" line_range_start={3} line_range_end={7}/>',
    '<Link url="https://example.test/path?q=1&amp;b=2" title="Example link"/>',
    '<Entity value="Example entity" category="concept"/> <FollowUp query="Next question" value="Next step"/>',
    '<WritingBlock id="private-id" subject="Example draft">\n**Bold draft** with <Link url="https://example.test">nested link</Link>.\n</WritingBlock>',
    '<CodeBlock language="js">\nconst sample = "<Cite ref=\'example\'/>";\n</CodeBlock>',
    ' `<Link title="inline example"/>`',
    '~~~html\n<Cite ref="fenced-example"/>\ncitefenced\n~~~',
    '> A quote with <Link title="quoted label"/>',
  ].join("\n\n");
  const result = extractRichFixture(source, {
    content_references: [{ type: "grouped_webpages", items: [{ refs: [{ turn_index: 1, ref_type: "search", ref_index: 2 }],
      url: "https://example.test/resolved" }] }],
    search_result_groups: [{ entries: [{ url: "https://example.test/resolved", title: "Resolved source" }] }],
  });
  assert.match(result.search.headings, /Example draft/);
  assert.match(result.search.body, /Bold draft with nested link/);
  assert.doesNotMatch(result.search.body, /private-id|turn1search2|archiverichplaceholder/);
  assert.match(result.search.code, /fenced-example/);
  assert.match(result.search.code, /const sample/);
});

test("keeps visible text when a block is incomplete and ignores citation identifiers", () => {
  const result = extractRichFixture([
    '<WritingBlock id="test">', "Still readable.",
    '<Link url="javascript:alert(1)" title="Unsafe example"/>',
    '<Cite ref="unkeyed"/> unknown{"internal":"payload"}',
  ].join("\n\n"));
  assert.match(result.search.body, /Still readable/);
  assert.doesNotMatch(result.search.body, /internal|unkeyed/);
});

test("extracts text from layout, tables and nested Markdown", () => {
  const result = extractRichFixture([
    '<box border={{size:2, color:"info", style:"dashed"}} radius="lg" padding={{x:3,y:1}} gap={2} clip>',
    '<grid columns={2} gap="sm"><grid-item span={2}>',
    '<title size="xl">A panel title</title>',
    '<row justify="between"><badge color="success">Ready</badge><icon inline name="check"/></row>',
    '<text weight="semibold">**bold** and \\(x^2\\) <Cite ref="unknown"/></text>',
    '<caption>Caption with <Link title="an embedded link" url="https://example.test/"/></caption>',
    '</grid-item></grid>',
    '<divider/><spacer size={2}/>',
    '<list ordered><list-item>First item</list-item></list>',
    '<table><table-row><table-cell header>Metric</table-cell><table-cell>Value</table-cell></table-row></table>',
    '</box>',
    '<card background="url(https://example.test/hidden)" color="red;display:none"><col><text value="Final label"/></col></card>',
    '<list-item>Standalone item</list-item>',
    '<table-cell>Standalone cell</table-cell>',
    '<box>See `<text>literal text</text>`.</box>',
  ].join("\n"));
  assert.match(result.search.headings, /A panel title/);
  assert.match(result.search.body, /Caption with an embedded link/);
  assert.doesNotMatch(result.search.body, /grid-item|unknown|archiverichplaceholder/);
});

test("recovers readable content below an unfinished nested layout", () => {
  const result = extractRichFixture('<card><box gap={{unclosed:\n\nRemaining Markdown **inside**.');
  assert.match(result.search.body, /Remaining Markdown inside/);
});

test("extracts static template, SVG and chart text while omitting math", () => {
  const result = extractRichFixture([
    "{@body const width = 100; const vals = [{size: 20, name: 'Small'}, {size: 90, name: 'Large'}]}",
    '<card><title>Size comparison</title>',
    '<svg viewBox="0 0 100 90" width="100%">',
    '<defs><linearGradient id="fill"><stop offset="0%" stopColor="red"/><stop offset="100%" stopColor="blue"/></linearGradient></defs>',
    '{#each vals as entry,i}<rect x={i * 10} y={i * 12} width={entry.size / width * 90} height={10} fill="url(#fill)" onclick="alert(1)"/>',
    '<text x={i * 10} y={20}>{`${entry.name} ${i + 1}`}</text>{/each}</svg>',
    '{#if width >= 50 && vals.length === 2}<text>Wide</text>{:else}<text>Hidden wide fallback</text>{/if}',
    '{#if false}<text>Hidden disabled</text>{:else}<text>{width > 99 ? "Chosen" : "Other"}</text>{/if}',
    '  {#each vals as value}',
    '    <box width={`${value.size / width * 100}%`} background={value.size > 10 ? "#0369a1" : "#aaa"} />',
    '  {/each}',
    '<math display value={String.raw`\\frac{1}{2}`}/>',
    '<Chart content={{chartType:"line", meta:{title:"Trend", description:"Measured values"}, xKey:"period", xAxisLabel:"Period", yAxisLabel:"Count", series:[{dataKey:"n",label:"Cases",valueSuffix:" units"}], data:[{period:"First",n:3},{period:"Second",n:6}], annotations:[{y:4,label:"Target"}]}}/>',
    '<Chart content={{chartType:"bar", layout:"horizontal", xKey:"category", data:[{category:"Left",n:3},{category:"Right",n:5}]}}/>',
    '<Chart content={{chartType:"pie", nameKey:"category", valueKey:"n", data:[{category:"One",n:3},{category:"Two",n:5}]}}/>',
    '</card>',
  ].join("\n"));
  assert.match(result.search.body, /Small 1 Large 2[\s\S]*Wide[\s\S]*Chosen[\s\S]*Measured values/);
  assert.doesNotMatch(result.search.body, /Hidden|#each|const width|dataKey/);
});

test("rejects unsupported static execution and preserves recoverable content", () => {
  const result = extractRichFixture([
    '{@body const unsafe = globalThis.process}',
    '<box><text>{[].constructor.constructor("return 77")()}</text>',
    '{#each missing as entry}<text>Fallback label</text>{/each}',
    '<svg viewBox="0 0 20 20"><use href="https://example.test/unsafe.svg#id"/><rect style="fill:url(https://example.test/unsafe); stroke: blue"/></svg>',
    '<Chart content={{chartType:"unknown", data:[]}}/>',
    '</box>',
  ].join("\n"));
  assert.doesNotMatch(result.search.body, /globalThis|constructor|chartType/);
});

test("restores media from metadata, handles older tokens, and keeps useful fallbacks", () => {
  const result = extractRichFixture([
    '<AsyncImageGroup query={["Test landscape","Unavailable vista"]} aspectRatio="4:3" layout="grid"/>',
    '<AsyncImage query="An export without pixels" aspectRatio="16:9" maxWidth={240}/>',
    '<MapWidgetV2 title="Places to visit" points={[{ref:"turn0local0"}, {id:"point-two",name:"Second place",address:"10 Test Lane"}]} carousel/>',
    'products{"selections":["turn0product0"]}',
    'product_entity["product","Synthetic gadget"]',
    'videoArchived clipturn0video0',
    'navlistArticlesturn0news0',
    'genui{"citation":{"ref":"turn0search0"}}',
    'genui{"unavailable_widget":{"type_id":"internal-value"}}',
  ].join("\n\n"), { content_references: [
    { type: "image_group", images: [{ image_search_query: "Test landscape",
      image_result: { title: "A saved image result", thumbnail_url: "https://example.test/image.png" } }] },
    { type: "map", entities: [{ id: "turn0local0", name: "First place", latitude: 12.3, longitude: -45.6 }] },
    { type: "products", products: [{ title: "Synthetic gadget", url: "https://example.test/product",
      price: "$20", cite: "turn0product0" }] },
    { type: "video", title: "Archived clip", url: "https://example.test/video" },
    { type: "nav_list", items: [{ title: "First article", url: "https://example.test/article" }] },
    { type: "webpage", refs: ["turn0search0"], title: "Source label", url: "https://example.test/source" },
  ] });
  assert.match(result.search.body, /An export without pixels[\s\S]*Second place[\s\S]*Synthetic gadget/);
  assert.doesNotMatch(result.search.body, /turn0|internal-value|unavailable_widget|AsyncImage/);
});


test("keeps nested fenced widget examples inert across blank lines", () => {
  const result = extractRichFixture([
    '<box gap={2}>',
    '  Here is an example.',
    '',
    '  ```html',
    '  <AppBlock title="Example only">',
    '',
    '  <script>throw new Error("must stay inert");</script>',
    '  </AppBlock>',
    '  ```',
    '  <text>Visible after the example</text>',
    '</box>',
  ].join("\n"));
  assert.match(result.search.code, /must stay inert/);
  assert.match(result.search.body, /Visible after the example/);
});

test("keeps adjacent HTML, link targets and TeX independent of component syntax", () => {
  const result = extractRichFixture([
    '<box gap={3}>',
    '  <UnknownLogo src="https://example.test/logo"/>',
    '  <Link url="https://example.test/destination" title="Visible destination"/>',
    '  <text>The formula is \\(e=\\lim_{n\\to\\infty}(1+1/n)^n\\).</text>',
    '  <text>Reference URL: <https://{region}.example.test>.</text>',
    '</box>',
  ].join("\n"));
  assert.match(result.search.body, /Visible destination/);
});


test("extracts both columns of an indented templated comparison", () => {
  const source = [
    "## Comparison",
    "",
    "<grid columns={2}>",
    ...[
      ["Sliding windows", '["ab","bc","cd","de","abc","bcd","cde","abcd","bcde"]', "Matches in the middle"],
      ["Prefixes", '["ab","abc"]', "Matches at the start"],
    ].flatMap(([title, entries, explanation]) => [
      "\t<grid-item>",
      "\t	<box>",
      "\t		### " + title,
      "",
      "\t		<caption>Comparison sample</caption>",
      "\t		<row>",
      "\t			{#each " + entries + " as token}",
      "\t				<box>{token}</box>",
      "\t			{/each}",
      "\t		</row>",
      "\t		<divider/>",
      "\t		<text>" + explanation + "</text>",
      "\t	</box>",
      "\t</grid-item>",
    ]),
    "</grid>",
    "",
    "Explanatory paragraph after the comparison.",
  ].join("\r\n");
  const result = extractRichFixture(source);
  assert.match(result.search.body, /ab bc cd de abc bcd cde abcd bcde/);
  assert.match(result.search.headings, /Sliding windows[\s\S]+Prefixes/);
  assert.match(result.search.body, /Matches in the middle[\s\S]+Matches at the start[\s\S]+Explanatory paragraph/);
  assert.doesNotMatch(result.search.code, /Comparison sample|Matches in the middle/);

});

test("keeps code delimiters, raw math, and legacy quotes in their own syntax", () => {
  const result = extractRichFixture([
    "<box>",
    "  ```html",
    "      ```",
    "  </box><AppBlock><script>inertExample()</script></AppBlock>",
    "  ```",
    "",
    "  Archived **quoted text** and <Link title='Still visible'/>.",
    "  <math>\\frac{1}{2} < x</math>",
    "</box> Trailing paragraph.",
    "",
    "<card><AppBlock>Unclosed application</card>",
    "",
    "Readable after the malformed component.",
  ].join("\n"));
  assert.match(result.search.body, /Readable after the malformed component/);
  assert.doesNotMatch(result.search.body, /frac|[]/);
  assert.match(result.search.code, /inertExample/);
  assert.match(result.search.body, /Archived quoted text.*Still visible/);
});


test("supports Markdown blocks inside a text component", () => {
  const result = extractRichFixture([
    "<box>",
    "  **Overview**",
    "  <text size='sm'>### Detailed notes",
    "",
    "    A paragraph after the heading.",
    "",
    "    ```js",
    "    const snippet = 3;",
    "    ```",
    "  </text>",
    "  <divider/>",
    "  <text>Inline note</text>",
    "</box>",
  ].join("\n"));
  assert.match(result.search.headings, /Detailed notes/);
  assert.match(result.search.body, /A paragraph after the heading/);
  assert.match(result.search.code, /const snippet = 3/);
});
