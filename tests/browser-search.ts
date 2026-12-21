import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { findBrowsers, withBrowser } from "../src/search/browsers.ts";
import type { SearchConfig } from "../src/search/browsers.ts";
import { writeSearchData } from "../src/search/build.ts";
import type { SearchOrder } from "../src/client/search-results.ts";
import type { DisplayDocument, SearchManifest, SegmentedDocument, TokenCount } from "../src/search/types.ts";
import { readGzip } from "./build-fixture.ts";

interface SearchObservation {
  query: string;
  terms: string[];
  includeCode: boolean;
  order: SearchOrder;
  urls: string[];
}

interface BrowserObservation {
  sample: TokenCount[];
  searches: SearchObservation[];
  measurements: {
    initialDataBytes: number;
    searchMs: number;
    pageChangeMs: number;
    resultRows: number;
    resultElements: number;
  };
}

type Audit = Record<string, { requests: number; bytes: number }>;

async function observeSearch(mixed: string): Promise<BrowserObservation> {
  const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  async function waitFor(condition: () => boolean, label: string) {
    const deadline = Date.now() + 8000;
    while (!condition()) {
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
      await pause(10);
    }
  }
  function verify(ok: unknown, message: string): asserts ok {
    if (!ok) throw new Error(message);
  }
  const audit = async (mode: string): Promise<Audit> => (await fetch(`/audit/${mode}`)).json();

  async function open(mode: string, initial = "recent") {
    const frame = document.createElement("iframe");
    frame.src = `./${mode}/#?c=chatgpt/old-link&anchor=message-old`;
    frame.width = "950";
    frame.height = "650";
    const loaded = new Promise<void>((resolve) => frame.addEventListener("load", () => resolve(), { once: true }));
    document.body.append(frame);
    await loaded;
    const doc = frame.contentDocument!;
    const get = <T extends HTMLElement>(selector: string) => doc.querySelector<T>(selector)!;
    const query = get<HTMLInputElement>("#search-query");
    const code = get<HTMLInputElement>("#search-code");
    const order = get<HTMLSelectElement>("#search-order");
    const status = get("#search-status");
    const state = () => status.dataset.state;
    const links = () => [...doc.querySelectorAll("#search-results a")].map((link) => link.getAttribute("href")!);
    const retry = get<HTMLButtonElement>("#search-retry");
    const previous = get<HTMLButtonElement>("#search-previous");
    const next = get<HTMLButtonElement>("#search-next");
    const pageCount = get("#search-page-count");
    const pagination = get("#search-pagination");
    const language = get<HTMLSelectElement>("#ui-language");
    await waitFor(() => state() === initial, `${mode} initial ${initial}`);
    return {
      state, status, links, retry, previous, next, pageCount, pagination, query, code, order, language, frame,
      setInput(value: string) {
        query.value = value;
        query.dispatchEvent(new Event("input"));
      },
      async search(value: string, includeCode = false, selected: SearchOrder = "full-text-first") {
        code.checked = includeCode;
        order.value = selected;
        order.dispatchEvent(new Event("change"));
        this.setInput(value);
        await waitFor(() => state() === "complete", `${mode} query "${value}" (${status.textContent})`);
        const urls = links();
        verify(urls.length <= 20 && new Set(urls).size === urls.length, "Page should contain at most 20 distinct rows");
        return urls;
      },
      marks: (selector: string) => [...doc.querySelectorAll(`#search-results ${selector} mark`)].map((mark) => mark.textContent),
      get, close: () => frame.remove(),
    };
  }

  const segmenter = new Intl.Segmenter("ja", { granularity: "word" });
  const termsFor = (text: string) => [...segmenter.segment(
    text.normalize("NFKC").replace(/\p{Script=Latin}+/gu, (latin) => latin.toLowerCase()),
  )].map(({ segment }) => segment).filter((token) => /[\p{L}\p{N}]/u.test(token));
  const counts = new Map<string, number>();
  for (const token of termsFor(mixed)) counts.set(token, (counts.get(token) ?? 0) + 1);

  const live = await open("live");
  verify(live.links().length === 20 && live.status.getAttribute("aria-live") === "polite", "Recent conversations or live status missing.");
  const initial = Object.keys(await audit("live")).filter((file) => file.startsWith("search/")).sort();
  verify(initial.length === 2 && initial[0] === "search/manifest.json.gz" && /^search\/recent-/.test(initial[1]),
    `Unexpected initial files: ${initial}`);
  const liveWindow = live.frame.contentWindow!;
  verify(liveWindow.location.hash.includes("old-link") && !live.get("dialog, aside, .conversation"),
    "A legacy fixed link did not open the regular search screen.");
  verify(live.order.value === "full-text-first" && !live.code.checked, "Wrong default search controls.");
  const theme = live.get<HTMLSelectElement>("#theme");
  for (const value of ["dark", "light", "system"]) {
    theme.value = value;
    theme.dispatchEvent(new Event("change"));
    verify(theme.ownerDocument.documentElement.dataset.theme === value, `Theme ${value} did not apply.`);
  }
  for (const width of [950, 320]) {
    live.frame.width = String(width);
    await pause(50);
    const doc = live.query.ownerDocument;
    verify(doc.documentElement.scrollWidth <= width && live.query.getBoundingClientRect().width > 200 &&
      live.get(".search-options").getBoundingClientRect().width <= width, `Search overflows at ${width}px.`);
    liveWindow.scrollTo(0, 450);
    await pause(30);
    verify(live.query.getBoundingClientRect().top >= 0 && live.get(".search-options").getBoundingClientRect().bottom < 190,
      `Search controls went out of view at ${width}px.`);
  }
  live.frame.width = "950";
  liveWindow.scrollTo(0, 0);
  const copy = live.get<HTMLButtonElement>(".copy-url");
  const title = live.get<HTMLAnchorElement>("#search-results a");
  verify(title.href.startsWith("https://chatgpt.com/c/") && title.target === "_blank" &&
    title.relList.contains("noopener") && title.relList.contains("noreferrer"), "Wrong conversation link.");
  const copied: string[] = [];
  let failCopy = false;
  Object.defineProperty(liveWindow.navigator, "clipboard", {
    configurable: true,
    value: { async writeText(url: string) { if (failCopy) throw new Error("Denied"); copied.push(url); } },
  });
  copy.click();
  await waitFor(() => copy.textContent === "Copied", "clipboard success");
  verify(copied.join() === title.href && live.get("#copy-status").textContent === "Copied", "Wrong URL or copy status.");
  failCopy = true;
  copy.click();
  await waitFor(() => copy.textContent === "Could not copy", "clipboard failure");
  verify(copied.length === 1 && live.get("#copy-status").textContent === "Could not copy", "Copy failure was not announced.");

  live.query.dispatchEvent(new Event("compositionstart"));
  live.setInput("DNS");
  await pause(250);
  verify(live.state() === "recent", "Search ran during IME composition.");
  live.query.dispatchEvent(new Event("compositionend"));
  await waitFor(() => live.state() === "searching" && live.links().length > 0, "provisional DNS titles");
  verify(live.marks("a").some((mark) => mark?.toLowerCase() === "dns"), "Provisional title is missing its highlight");
  await waitFor(() => live.state() === "complete", "final DNS results");
  verify(live.links().length >= 2, "DNS final results missing.");

  verify((await live.search("iostream")).length === 0, "Code matched when disabled.");
  verify(!Object.keys(await audit("live")).some((file) => /^search\/code-/.test(file)), "Code shards loaded before opt-in.");
  verify((await live.search("iostream", true)).length === 1 && !live.marks("a").length, "Code match or highlight was incorrect.");
  live.language.value = "ja";
  live.language.dispatchEvent(new Event("change"));
  verify(live.status.textContent === "1件の会話が見つかりました", "Japanese result count missing.");
  live.language.value = "en";
  live.language.dispatchEvent(new Event("change"));

  const searches: SearchObservation[] = [];
  async function observe(query: string, includeCode: boolean, order: SearchOrder) {
    const urls = await live.search(query, includeCode, order);
    searches.push({ query, includeCode, order, urls, terms: termsFor(query) });
  }
  for (const order of ["full-text-first", "title-first", "relevance"] as const) await observe("DNS", false, order);
  for (const [index, query] of ["DNS 構築", "systemd 構", "C++", "WSL --import", ".gitignore", "/etc/hosts",
    "systemd-resolved", "bash apt", "Python スクリプト", "構", "Ｌｉｎｕｘ", "Linux-DNS", "++"].entries()) {
    const order = (["full-text-first", "title-first", "relevance"] as const)[index % 3];
    await observe(query, index % 2 === 0, order);
  }
  verify(live.marks("a").length === 0 && live.links().length === 0, "Punctuation-only input matched conversations.");
  verify(!Object.keys(await audit("live")).some((file) => /\/icu\//.test(file)), "Native Intl search loaded ICU.");
  const settings = await live.search("Linux", false, "title-first");
  verify(settings.length > 0 && live.marks("p").some((mark) => mark?.toLowerCase() === "linux"),
    "A first-question excerpt is missing its highlight.");
  verify(liveWindow.localStorage.getItem("blog-search-order") === "title-first", "Sort order was not saved.");
  const cppResults = (await live.search("C++")).join();
  live.close();

  const saved = await open("saved");
  verify(saved.order.value === "title-first", "Saved sort order was not restored at startup.");
  saved.close();

  for (const mode of ["icu", "icu-init", "icu-retry"]) {
    const ui = await open(mode);
    verify(!Object.keys(await audit(mode)).some((file) => /\/icu\//.test(file)), `${mode} fetched ICU before searching.`);
    if (mode === "icu-retry") {
      ui.setInput("C++");
      await waitFor(() => ui.state() === "error" && !ui.retry.hidden, "ICU network error");
      verify(ui.links().length === 20, "ICU load failure did not leave recent conversations visible.");
      ui.retry.click();
      await waitFor(() => ui.state() === "complete", "ICU retry");
      verify(ui.links().some((url) => url.includes("cpp-example")), "ICU retry failed to find the C++ conversation.");
    } else {
      verify((await ui.search("C++")).some((url) => url.includes("cpp-example")), "ICU title search failed.");
      verify((await ui.search("iostream", true)).length === 1, "ICU code search failed.");
      verify((await ui.search("DNS")).length >= 2, "ICU full-text search failed.");
    }
    verify((await audit(mode))["assets/icu/icu_capi.wasm"].requests === (mode === "icu-retry" ? 2 : 1),
      `${mode} did not load and reuse Wasm as expected.`);
    ui.close();
  }

  const stale = await open("stale");
  stale.setInput("DNS");
  await waitFor(() => stale.links().length > 0, "first provisional search");
  stale.setInput("C++");
  await waitFor(() => stale.state() === "complete" && stale.links().some((url) => url.includes("cpp-example")),
    "final result after re-entry");
  await pause(350);
  verify(stale.state() === "complete" && stale.links().join() === cppResults,
    "An outdated search replaced newer results.");
  stale.close();

  const limited = await open("limited");
  limited.setInput("Older conversation");
  await waitFor(() => limited.state() === "title-only", "title search without a Worker");
  verify(limited.retry.hidden && limited.code.disabled && !limited.get("#search-limited").hidden,
    "Title-only mode displayed the wrong controls.");
  const firstTitles = limited.links();
  verify(firstTitles.length === 20 && limited.pageCount.textContent === "Page 1 of 5", "Wrong first title page.");
  limited.next.click();
  await waitFor(() => limited.pageCount.textContent === "Page 2 of 5", "next title page");
  verify(limited.links().length === 20 && limited.links().every((url) => !firstTitles.includes(url)),
    "Title-only pagination repeated or lost results.");
  limited.previous.click();
  await waitFor(() => limited.pageCount.textContent === "Page 1 of 5", "previous title page");
  verify(limited.links().join() === firstTitles.join(), "Previous did not restore the first title page.");
  limited.close();

  for (const mode of ["creation", "runtime", "timeout", "corrupt-index", "updates", "incompatible"]) {
    const ui = await open(mode);
    ui.setInput("DNS");
    await waitFor(() => ui.state() === "title-only" && !ui.retry.hidden, `${mode} title fallback`);
    const titles = ui.links().join();
    verify(titles.length && ui.code.disabled && !ui.get("#search-unavailable").hidden, `${mode} did not offer title search.`);
    if (mode === "updates") {
      for (const reason of ["manifest request", "recent request", "invalid conversation data"]) {
        ui.retry.click();
        await waitFor(() => !ui.retry.hidden, `retry after ${reason}`);
        verify(ui.state() === "title-only" && ui.links().join() === titles, `Failed ${reason} mixed generations.`);
      }
    }
    ui.retry.click();
    await waitFor(() => ui.state() === (mode === "incompatible" ? "reload" : "complete") && ui.retry.hidden,
      `${mode} retry`);
    if (mode === "updates") {
      verify(ui.links().join() === "https://chatgpt.com/c/new-title,https://chatgpt.com/c/new-body", "Retry mixed in old indexes or details.");
    } else if (mode !== "incompatible") {
      verify(!ui.code.disabled && ui.links().length >= 2, `${mode} did not restore full text.`);
    }
    ui.close();
  }
  for (const mode of ["manifest", "recent"]) {
    const ui = await open(mode, "error");
    verify(!ui.retry.hidden && !ui.links().length, `${mode} missing initial error UI.`);
    ui.retry.click();
    await waitFor(() => ui.state() === "recent" && ui.retry.hidden && ui.links().length === 20, `${mode} recovery`);
    ui.close();
  }

  const scale = await open("scale");
  const initialFiles = await audit("scale");
  const initialDataBytes = Object.entries(initialFiles).filter(([file]) => file.startsWith("search/"))
    .reduce((sum, [, file]) => sum + file.bytes, 0);
  const started = performance.now();
  await scale.search("benchmark");
  const searchMs = performance.now() - started;
  verify(scale.status.textContent === "10000 conversations found" && scale.pageCount.textContent === "Page 1 of 500", "Wrong benchmark count.");
  const resultRows = scale.links().length;
  const resultElements = scale.get("#search-results").querySelectorAll("*").length;
  scale.next.focus();
  verify(scale.next.ownerDocument.activeElement === scale.next, "Next button is unreachable from the keyboard.");
  const before = await audit("scale");
  const paged = performance.now();
  scale.next.click();
  await waitFor(() => scale.pageCount.textContent === "Page 2 of 500", "benchmark page 2");
  const pageChangeMs = performance.now() - paged;
  const external = scale.get<HTMLAnchorElement>("#search-results a");
  const savedSearch = scale.links().join();
  const savedPage = scale.pageCount.textContent;
  const scaleWindow = scale.frame.contentWindow!;
  scaleWindow.scrollTo(0, 480);
  const savedScroll = scaleWindow.scrollY;
  let nativeLink = false;
  scaleWindow.addEventListener("click", (event) => {
    nativeLink = !event.defaultPrevented && event.target === external;
    event.preventDefault(); // Avoid visiting ChatGPT from a test browser.
  }, { once: true });
  external.click();
  verify(nativeLink && external.target === "_blank" && external.rel === "noopener noreferrer",
    "The conversation click was intercepted or would navigate the same tab.");
  verify(scale.query.value === "benchmark" && scale.links().join() === savedSearch && scale.pageCount.textContent === savedPage &&
    scaleWindow.scrollY === savedScroll, "Opening a conversation changed the Finder state.");
  const after = await audit("scale");
  for (const [file, { requests }] of Object.entries(after)) {
    if (/\/((title|text|code)-|manifest\.json\.gz)/.test(file)) {
      verify(requests === before[file]?.requests, `Page change reloaded ${file}`);
    }
  }

  for (const [term, count] of [["moreforty", 41], ["missing", 0], ["one", 1], ["twenty", 20],
    ["moretwenty", 21], ["forty", 40]] as const) {
    const first = await scale.search(term);
    const expected = count === 0 ? "No matching conversations." : count === 1 ? "1 conversation found" : `${count} conversations found`;
    verify(scale.status.textContent === expected, `Wrong total for ${term}`);
    verify(first.length === Math.min(20, count) && scale.pagination.hidden === (count <= 20), `Wrong page controls for ${term}`);
    if (count <= 20) continue;
    const pages = Math.ceil(count / 20);
    verify(scale.previous.getAttribute("aria-disabled") === "true", "Previous is active on page 1.");
    if (count === 41) {
      scale.next.click();
      await pause(25);
      scale.previous.click();
      await pause(400);
      verify(scale.links().join() === first.join(), "A slow page overwrote a newer page request.");
    }
    const all = [...first];
    for (let page = 2; page <= pages; page++) {
      scale.next.click();
      await waitFor(() => scale.pageCount.textContent === `Page ${page} of ${pages}`, `${term} page ${page}`);
      all.push(...scale.links());
    }
    verify(new Set(all).size === count && all.length === count, `${term} lost or duplicated results.`);
    verify(scale.next.getAttribute("aria-disabled") === "true", "Next is active on the last page.");
    scale.previous.click();
    await waitFor(() => scale.pageCount.textContent === `Page ${pages - 1} of ${pages}`, "previous page");
    if (count === 41) {
      scale.code.checked = true;
      scale.code.dispatchEvent(new Event("change"));
    } else {
      scale.order.value = "title-first";
      scale.order.dispatchEvent(new Event("change"));
    }
    await waitFor(() => scale.state() === "complete" && scale.pageCount.textContent === `Page 1 of ${pages}`, "reset to page 1");
    verify(scale.links().join() === first.join(), "Page 1 reset showed another set of conversations.");
  }
  verify(Object.entries(await audit("scale")).filter(([file]) => file.startsWith("search/"))
    .every(([, { requests }]) => requests === 1), "The large search fetched a search data file more than once.");
  scale.close();
  return { sample: [...counts], searches, measurements: {
    initialDataBytes, searchMs: Math.round(searchMs), pageChangeMs: Math.round(pageChangeMs), resultRows, resultElements,
  } };
}

function setUp(mode: string) {
  localStorage.clear();
  localStorage.setItem("blog-interface-language", "en");
  if (mode === "saved") localStorage.setItem("blog-search-order", "title-first");
  if (mode === "limited") Object.defineProperty(window, "Worker", { value: undefined });
  if (mode === "icu" || mode === "icu-retry") {
    Object.defineProperty(Intl, "Segmenter", { value: undefined });
  } else if (mode === "icu-init") {
    Object.defineProperty(Intl, "Segmenter", { value: function () { throw new Error("Intl initialization failed"); } });
  }
  if (["creation", "runtime", "timeout"].includes(mode)) {
    const RealWorker = Worker;
    let attempt = 0;
    globalThis.Worker = function (url: string | URL, options?: WorkerOptions) {
      if (attempt++) return new RealWorker(url, options);
      if (mode === "creation") throw new Error("Cannot create Worker");
      const worker = new EventTarget();
      return Object.assign(worker, {
        postMessage({ type }: { type: string }) {
          if (mode === "runtime" && type === "search") {
            setTimeout(() => worker.dispatchEvent(new ErrorEvent("error")), 0);
          }
        },
        terminate() {},
      });
    } as unknown as typeof Worker;
    if (mode === "timeout") {
      const native = window.setTimeout;
      const fasterTimeout: Window["setTimeout"] = (handler, delay, ...args) =>
        native(handler, delay === 15_000 ? 500 : delay, ...args);
      Object.defineProperty(window, "setTimeout", { value: fasterTimeout });
    }
  }
}

const mediaTypes: Record<string, string> = {
  ".css": "text/css", ".html": "text/html", ".js": "text/javascript", ".gz": "application/gzip", ".wasm": "application/wasm",
};

export async function checkBrowserSearch(config: SearchConfig, base: URL, output: string, work: string, mixed: string) {
  const html = (await readFile(join(output, "index.html"), "utf8"))
    .replaceAll(`"${base.pathname}assets/`, '"./assets/')
    .replace(`"${base.pathname}search/manifest.json.gz"`, '"./search/manifest.json.gz"');
  const browsers = await findBrowsers(config);
  const published: SearchManifest = JSON.parse(await readGzip(join(output, "search/manifest.json.gz")));
  const updatedSearch = join(work, "updated-search");
  const empty = { title: [], description: [], headings: [], body: [], code: [] };
  const updated = await writeSearchData(updatedSearch, [
    { ...empty, id: "new-title", title: [["dns", 1]] },
    { ...empty, id: "new-body", body: [["dns", 1]] },
  ], [
    { id: "new-title", title: "DNS after publication", description: "", published: "2026-01-01", url: "https://chatgpt.com/c/new-title" },
    { id: "new-body", title: "Another new conversation", description: "", published: "2026-01-02", url: "https://chatgpt.com/c/new-body" },
  ]);
  const scaleSearch = join(work, "scale-search");
  const display: DisplayDocument[] = [];
  const documents: SegmentedDocument[] = [];
  for (let i = 0; i < 10_000; i++) {
    const id = String(i);
    display.push({
      id, title: `Benchmark conversation ${i}`, url: `https://chatgpt.com/c/benchmark-${i}`,
      description: `Synthetic conversation ${i} for measuring loading and result rendering with a large search index.`,
      published: new Date(Date.UTC(2000, 0, i + 1)).toISOString(),
    });
    const body: TokenCount[] = [[`vocabulary${i}`, 1]];
    for (const [word, count] of [["one", 1], ["twenty", 20], ["moretwenty", 21], ["forty", 40], ["moreforty", 41]] as const) {
      if (i % 200 === 0 && i / 200 < count) body.push([word, 1]);
    }
    documents.push({ ...empty, id, title: [["benchmark", 1], ["conversation", 1]], body });
  }
  const scale = await writeSearchData(scaleSearch, documents, display.toReversed());
  assert.equal(scale.details.length, 157);
  assert.ok(scale.text.length > 1, "Synthetic test should exercise multiple vocabulary shards");
  const slowDetails = new Set(Array.from({ length: 20 }, (_, i) => scale.details[Math.floor(i * 200 / 64)]));

  // Share file reads across browsers and warm the benchmark files before measuring.
  const cache = new Map<string, Promise<Buffer>>();
  function loadFile(path: string) {
    if (!cache.has(path)) cache.set(path, readFile(path));
    return cache.get(path)!;
  }
  await Promise.all(["manifest.json.gz", scale.recent, ...scale.title, ...scale.text, ...scale.details]
    .map((file) => loadFile(join(scaleSearch, typeof file === "string" ? file : file.file))));

  return Promise.all(browsers.map(async (browser) => {
    const requests: Record<string, Audit> = {};
    const failed = new Set<string>();
    let resolve!: (observation: BrowserObservation) => void;
    let reject!: (error: Error) => void;
    const result = new Promise<BrowserObservation>((onResult, onError) => {
      resolve = onResult;
      reject = onError;
    });
    const server = createServer(async (request, response) => {
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      function reply(type: string, body: string) {
        response.writeHead(200, { "Content-Type": `${type}; charset=utf-8` }).end(body);
      }
      try {
        if (path === "/") return reply("text/html", '<!doctype html><script type="module" src="/test.js"></script>');
        if (path === "/test.js") {
          return reply("text/javascript", `
            try {
              const observation = await (${observeSearch})(${JSON.stringify(mixed)});
              await fetch("/result", { method: "POST", body: JSON.stringify({ observation }) });
            } catch (error) {
              await fetch("/result", { method: "POST", body: JSON.stringify({ error: String(error) }) });
            }
          `);
        }
        if (path === "/result" && request.method === "POST") {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(chunk);
          const { observation, error } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          response.writeHead(204).end();
          if (error) reject(new Error(error));
          else resolve(observation);
          return;
        }
        if (path.startsWith("/audit/")) return reply("application/json", JSON.stringify(requests[path.split("/")[2]] ?? {}));
        const [, mode, directory, ...rest] = path.split("/");
        const file = rest.join("/");
        if (!directory) return reply("text/html", html.replace(/<script type="module"/, '<script src="./setup.js"></script><script type="module"'));
        if (directory === "setup.js") return reply("text/javascript", `(${setUp})(${JSON.stringify(mode)});`);
        if (!["assets", "search"].includes(directory) || !/^(?:(?:icu|[a-f0-9]{16})\/)?[\w.-]+$/.test(file)) {
          response.writeHead(404).end();
          return;
        }
        const audit = requests[mode] ??= {};
        const entry = audit[`${directory}/${file}`] ??= { requests: 0, bytes: 0 };
        const count = ++entry.requests;
        const nextGeneration = mode === "updates" && (audit["search/manifest.json.gz"]?.requests ?? 0) >= 3;
        if (
          (file === "manifest.json.gz" && ((mode === "manifest" && count === 1) || (mode === "updates" && count === 2))) ||
          (mode === "updates" && file === updated.recent && count === 1) ||
          (mode === "icu-retry" && file === "icu/icu_capi.wasm" && count === 1)
        ) {
          response.writeHead(503, { "Cache-Control": "no-store" }).end();
          return;
        }
        if (mode === "updates" && file === updated.recent && count === 2) {
          response.writeHead(200, { "Content-Type": "application/gzip", "Cache-Control": "no-store" }).end(gzipSync("[{}]"));
          return;
        }
        if (["updates", "incompatible"].includes(mode) && file.startsWith("text-") && !failed.has(mode)) {
          failed.add(mode);
          response.writeHead(503, { "Cache-Control": "no-store" }).end();
          return;
        }
        if (mode === "incompatible" && file === "manifest.json.gz" && count > 1) {
          response.writeHead(200, { "Content-Type": "application/gzip", "Cache-Control": "no-store" })
            .end(gzipSync(JSON.stringify({ ...published, version: 2 })));
          return;
        }
        if ((mode === "live" || mode === "stale") && file.startsWith("text-") && !failed.has(mode)) {
          failed.add(mode);
          await new Promise((done) => setTimeout(done, 300));
        }
        if (mode === "scale" && slowDetails.has(file)) await new Promise((done) => setTimeout(done, 125));
        const source = directory !== "search" ? join(output, directory)
          : mode === "scale" ? scaleSearch : nextGeneration ? updatedSearch : join(output, "search");
        let contents = await loadFile(join(source, file));
        let cacheControl = file === "manifest.json.gz" ? "public, max-age=3600" : "no-store";
        if (mode === "corrupt-index" && file.startsWith("text-") && !failed.has(mode)) {
          failed.add(mode);
          contents = contents.subarray(0, -8);
          cacheControl = "private, max-age=31536000, immutable";
        }
        if (mode === "recent" && file === published.recent && count === 1) {
          contents = contents.subarray(0, -8);
          cacheControl = "private, max-age=31536000, immutable";
        }
        entry.bytes += contents.length;
        response.writeHead(200, {
          "Content-Type": mediaTypes[extname(file)], "Content-Length": contents.length,
          "Cache-Control": cacheControl,
        }).end(contents);
      } catch (error) {
        response.writeHead(500).end(String(error));
      }
    });
    try {
      await once(server.listen(0, "127.0.0.1"), "listening");
      const { port } = server.address() as { port: number };
      const observation = await withBrowser(browser, join(work, `ui-${browser.name}`), config.timeout,
        new AbortController().signal, ({ visit }) => visit(`http://127.0.0.1:${port}/`, result, 90_000));
      assert.equal(requests.updates["search/manifest.json.gz"].requests, 5);
      assert.equal(requests.updates[`search/${published.recent}`].requests, 1);
      assert.equal(requests.updates[`search/${updated.recent}`].requests, 3);
      return { name: browser.name, ...observation };
    } finally {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
  }));
}
