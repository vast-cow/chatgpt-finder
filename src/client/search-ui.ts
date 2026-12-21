import { validateSearchManifest } from "../search/manifest.ts";
import { createIntlTokenizer } from "../search/tokenize.ts";
import { detailsShardSize, searchManifestVersion, searchPageSize } from "../search/types.ts";
import type { ConversationDetails, SearchManifest } from "../search/types.ts";
import { hasNewSearchPage } from "./search-revision.ts";
import { decodeGzip } from "./gzip.ts";
import type { Label } from "./labels.ts";
import { appendHighlightedText, highlightTerms } from "./search-highlight.ts";
import { searchOrderLabels, searchPage } from "./search-results.ts";
import type { SearchOrder } from "./search-results.ts";
import type { SearchPage, WorkerRequest, WorkerResponse } from "./worker-protocol.ts";

const orderKey = "blog-search-order";
const searchTimeout = 15_000;
type SearchState = "loading" | "error" | "recent" | "searching" | "complete" | "title-only" | "reload";

interface SearchData {
  manifest: SearchManifest;
  recent: ConversationDetails[];
}

interface ActiveSearch {
  id: number;
  terms: string[];
  data: SearchData;
  cache?: RequestCache;
  title?: { page: SearchPage; painted: Promise<boolean> };
  fallback?: boolean;
  titleIds?: Promise<number[]>;
  pendingPage?: { id: number; page: number };
}

function readOrder(): SearchOrder {
  try {
    const stored = localStorage.getItem(orderKey);
    if (stored !== null && Object.prototype.hasOwnProperty.call(searchOrderLabels, stored)) return stored as SearchOrder;
  } catch {
    // Browser storage can be disabled.
  }
  return "full-text-first";
}

async function fetchJson(url: URL, cache?: RequestCache) {
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), searchTimeout);
  try {
    const response = await fetch(url, { cache, signal: abort.signal });
    if (!response.ok) throw new Error(`Search data request failed (${response.status})`);
    return await decodeGzip(response).json();
  } finally {
    clearTimeout(timeout);
  }
}

function afterPaint() {
  return new Promise<void>((resolve) => {
    const timeout = setTimeout(resolve, 50);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      clearTimeout(timeout);
      resolve();
    }));
  });
}

export function setupSearch(main: HTMLElement, translate: (label: Label) => string) {
  const query = main.querySelector<HTMLInputElement>("#search-query")!;
  const code = main.querySelector<HTMLInputElement>("#search-code")!;
  const order = main.querySelector<HTMLSelectElement>("#search-order")!;
  const list = main.querySelector<HTMLOListElement>("#search-results")!;
  const status = main.querySelector<HTMLElement>("#search-status")!;
  const limited = main.querySelector<HTMLElement>("#search-limited")!;
  const unavailable = main.querySelector<HTMLElement>("#search-unavailable")!;
  const retry = main.querySelector<HTMLButtonElement>("#search-retry")!;
  const pagination = main.querySelector<HTMLElement>("#search-pagination")!;
  const pageCount = main.querySelector<HTMLElement>("#search-page-count")!;
  const previous = main.querySelector<HTMLButtonElement>("#search-previous")!;
  const next = main.querySelector<HTMLButtonElement>("#search-next")!;
  const copyStatus = main.querySelector<HTMLElement>("#copy-status")!;
  const manifestUrl = new URL(main.dataset.manifest!, location.href);
  const base = new URL(".", manifestUrl).href;
  const details = new Map<string, Promise<ConversationDetails[]>>();
  const copyTimers = new WeakMap<HTMLButtonElement, ReturnType<typeof setTimeout>>();

  let data: SearchData | undefined;
  let active: ActiveSearch | undefined;
  let loading = false;
  let loadFailed = false;
  const workerSupported = typeof Worker === "function";
  let workerFailed = false;
  let reload = false;
  let worker: Worker | undefined;
  let requestId = 0;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let composing = false;
  let searchStatus: { state: SearchState; count: number; page: number } = { state: "loading", count: 0, page: 0 };
  let tokenizer: Promise<(text: string) => string[]> | undefined;
  let icuAttempts = 0;
  order.value = readOrder();

  async function createTokenizer() {
    try {
      return createIntlTokenizer();
    } catch {
      const url = new URL("./icu/tokenize.js", import.meta.url);
      if (icuAttempts++) url.searchParams.set("retry", String(icuAttempts));
      const { createIcuTokenizer }: typeof import("../search/icu-tokenizer.ts") = await import(url.href);
      return createIcuTokenizer();
    }
  }

  function updateControls() {
    retry.hidden = loading || reload || (!loadFailed && !workerFailed);
    limited.hidden = workerSupported || searchStatus.state === "error" || reload;
    unavailable.hidden = !workerFailed || searchStatus.state === "error";
    code.disabled = !workerSupported || workerFailed || reload;
    if (code.disabled) code.checked = false;
  }

  function setPageButtons(page: number, pages: number) {
    previous.setAttribute("aria-disabled", String(page <= 1));
    next.setAttribute("aria-disabled", String(page >= pages));
  }

  function renderStatus() {
    const { state, count, page } = searchStatus;
    const titles = () => translate(count === 1 ? "titleMatchOne" : "titleMatches").replace("{count}", String(count));
    let message: string;
    switch (state) {
      case "loading": message = translate("loading"); break;
      case "error": message = translate("searchError"); break;
      case "reload": message = translate("searchReload"); break;
      case "recent": message = translate("latestConversations"); break;
      case "searching": message = count ? translate("titleSearching").replace("{titles}", titles()) : translate("searching"); break;
      case "complete": message = count
        ? translate(count === 1 ? "resultCountOne" : "resultCount").replace("{count}", String(count))
        : translate("noResults"); break;
      case "title-only": message = count ? titles() : translate("noResults"); break;
    }
    status.dataset.state = state;
    if (status.textContent !== message) status.textContent = message;
    const pages = Math.ceil(count / searchPageSize);
    pageCount.hidden = !page || !pages;
    pageCount.textContent = pageCount.hidden ? "" : translate("searchPageCount")
      .replace("{page}", String(page)).replace("{pages}", String(pages));
    pagination.hidden = !page || pages <= 1;
    setPageButtons(active?.pendingPage?.page ?? page, pages);
    updateControls();
  }

  function setStatus(state: SearchState, count = 0, page = 0) {
    searchStatus = { state, count, page };
    renderStatus();
  }

  updateControls();

  async function copyUrl(button: HTMLButtonElement, url: string) {
    copyStatus.textContent = "";
    let label: Label = "copied";
    try {
      if (navigator.clipboard) await navigator.clipboard.writeText(url);
      else {
        const field = document.createElement("textarea");
        field.value = url;
        field.className = "clipboard-field";
        document.body.append(field);
        try {
          field.select();
          if (!document.execCommand("copy")) throw new Error("Clipboard unavailable");
        } finally {
          field.remove();
          if (document.activeElement === document.body) button.focus({ preventScroll: true });
        }
      }
    } catch {
      label = "copyFailed";
    }
    if (!button.isConnected) return;
    clearTimeout(copyTimers.get(button));
    button.dataset.i18n = label;
    button.textContent = translate(label);
    copyStatus.textContent = translate(label);
    copyTimers.set(button, setTimeout(() => {
      button.dataset.i18n = "copyUrl";
      button.textContent = translate("copyUrl");
    }, 2000));
  }

  function display(results: ConversationDetails[], terms: readonly string[] = []) {
    copyStatus.textContent = "";
    list.replaceChildren(...results.map((conversation) => {
      const item = document.createElement("li");
      const link = document.createElement("a");
      link.href = conversation.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      appendHighlightedText(link, conversation.title, terms);
      const description = document.createElement("p");
      appendHighlightedText(description, conversation.description, terms);
      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "copy-url";
      copy.dataset.i18n = "copyUrl";
      copy.textContent = translate("copyUrl");
      copy.addEventListener("click", () => void copyUrl(copy, conversation.url));
      item.append(link, copy);
      if (conversation.description) item.append(description);
      return item;
    }));
  }

  function loadDetails(file: string, limit: number, cache?: RequestCache) {
    let pending = details.get(file);
    if (!pending) {
      pending = fetchJson(new URL(file, base), cache).then((value: unknown) => {
        if (!Array.isArray(value) || value.length > limit || value.some((conversation) => !conversation ||
            typeof conversation.title !== "string" || typeof conversation.description !== "string" || typeof conversation.url !== "string" ||
            !/^https:\/\/chatgpt\.com\/c\/[\w.!~*'()%-]+$/.test(conversation.url))) {
          throw new Error("Invalid search details");
        }
        return value as ConversationDetails[];
      }).catch((error: unknown) => {
        details.delete(file);
        throw error;
      });
      details.set(file, pending);
    }
    return pending;
  }

  function isCurrent(search: ActiveSearch) {
    return active === search && !composing && !reload;
  }

  function pageDetails(search: ActiveSearch, page: SearchPage) {
    return Promise.all(page.ids.map(async (id) => {
      const file = search.data.manifest.details[Math.floor(id / detailsShardSize)];
      const conversation = file && (await loadDetails(file, detailsShardSize, search.cache))[id % detailsShardSize];
      if (!conversation) throw new Error("Missing search conversation details");
      return conversation;
    }));
  }

  async function showProvisionalTitles(search: ActiveSearch, page: SearchPage) {
    try {
      const conversations = await pageDetails(search, page);
      if (!isCurrent(search) || search.fallback) return false;
      display(conversations, highlightTerms(search.terms));
      setStatus("searching", page.count);
      // Give the provisional results a paint even when the final results are already cached.
      if (conversations.length) await afterPaint();
      return true;
    } catch {
      return false;
    }
  }

  function cancelSearch() {
    clearTimeout(debounce);
    clearTimeout(watchdog);
    active = undefined;
  }

  function stopWorker() {
    clearTimeout(watchdog);
    worker?.terminate();
    worker = undefined;
  }

  function showError(search: ActiveSearch) {
    if (!isCurrent(search)) return;
    loadFailed = true;
    display(search.data.recent);
    setStatus("error");
  }

  async function showFallbackPage(search: ActiveSearch, page: number) {
    const pending = search.pendingPage;
    const isRequested = () => isCurrent(search) && search.pendingPage === pending;
    try {
      // The worker may already have sent the first title page before full-text search failed.
      let result = page === 1 && search.title ? search.title.page : undefined;
      if (!result) {
        search.titleIds ??= import("./title-search.ts").then(({ searchTitles }) =>
          searchTitles(base, search.data.manifest, search.terms, search.cache));
        result = searchPage(await search.titleIds, page);
      }
      const conversations = await pageDetails(search, result);
      if (!isRequested()) return;
      search.pendingPage = undefined;
      display(conversations, highlightTerms(search.terms));
      if (pending && page !== searchStatus.page) focusResults();
      setStatus("title-only", result.count, page);
    } catch {
      if (isRequested()) {
        search.pendingPage = undefined;
        showError(search);
      }
    }
  }

  function showFallback(search: ActiveSearch) {
    if (!isCurrent(search) || search.fallback) return;
    search.fallback = true;
    search.pendingPage = undefined;
    setStatus("searching", searchStatus.state === "searching" ? searchStatus.count : 0);
    void showFallbackPage(search, 1);
  }

  function failWorker() {
    stopWorker();
    workerFailed = true;
    updateControls();
    if (active?.terms.length) showFallback(active);
    const failedData = data;
    void hasNewSearchPage().then((updated) => {
      if (updated && workerFailed && data === failedData) requireReload();
    });
  }

  function requireReload() {
    reload = true;
    cancelSearch();
    stopWorker();
    setStatus("reload");
  }

  async function showFinal(search: ActiveSearch, result: SearchPage) {
    const pending = search.pendingPage;
    const isRequested = () => isCurrent(search) && !search.fallback && search.pendingPage === pending;
    try {
      const [conversations] = await Promise.all([pageDetails(search, result), search.title?.painted]);
      if (!isRequested()) return;
      display(conversations, highlightTerms(search.terms));
      search.pendingPage = undefined;
      if (pending && pending.page !== searchStatus.page) focusResults();
      setStatus("complete", result.count, pending?.page ?? 1);
    } catch {
      if (isRequested()) failWorker();
    }
  }

  function startWorker(search: ActiveSearch) {
    if (worker) return worker;
    const instance = new Worker(new URL("./search-worker.js", import.meta.url), { type: "module" });
    worker = instance;
    instance.addEventListener("message", (event: MessageEvent<WorkerResponse>) => {
      const response = event.data;
      const search = active;
      if (worker !== instance || !search || !isCurrent(search)) return;
      if (response.id !== (search.pendingPage?.id ?? search.id)) return;
      if (response.type === "title") {
        search.title = { page: response, painted: showProvisionalTitles(search, response) };
      } else {
        clearTimeout(watchdog);
        if (response.type === "page") void showFinal(search, response);
        else failWorker();
      }
    });
    instance.addEventListener("error", (event) => {
      event.preventDefault();
      if (worker === instance) failWorker();
    });
    instance.addEventListener("messageerror", () => {
      if (worker === instance) failWorker();
    });
    instance.postMessage({ type: "init", base, manifest: search.data.manifest } satisfies WorkerRequest);
    return instance;
  }

  function send(search: ActiveSearch, request: WorkerRequest) {
    try {
      startWorker(search).postMessage(request);
      clearTimeout(watchdog);
      watchdog = setTimeout(failWorker, searchTimeout);
    } catch {
      failWorker();
    }
  }

  async function runSearch(search: ActiveSearch, raw: string) {
    try {
      tokenizer ??= createTokenizer().catch((error: unknown) => {
        tokenizer = undefined;
        throw error;
      });
      const tokenize = await tokenizer;
      if (!isCurrent(search)) return;
      search.terms = tokenize(raw);
    } catch {
      showError(search);
      return;
    }
    if (!search.terms.length) {
      setStatus("complete", 0, 1);
      return;
    }
    if (workerFailed || !workerSupported) {
      showFallback(search);
      return;
    }
    send(search, {
      type: "search", id: search.id, terms: search.terms, cache: search.cache,
      includeCode: code.checked, order: order.value as SearchOrder,
    });
  }

  function handleInput(cache?: RequestCache) {
    cancelSearch();
    if (composing || !data || reload) return;
    const raw = query.value.trim();
    if (!raw) {
      display(data.recent);
      setStatus("recent");
      return;
    }
    list.replaceChildren();
    setStatus("searching");
    const search: ActiveSearch = { id: ++requestId, terms: [], data, cache };
    active = search;
    debounce = setTimeout(() => void runSearch(search, raw), 200);
  }

  function focusResults() {
    list.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }

  function changePage(offset: number) {
    const search = active;
    if (!search || !isCurrent(search) ||
        (searchStatus.state !== "complete" && searchStatus.state !== "title-only")) return;
    const page = (search.pendingPage?.page ?? searchStatus.page) + offset;
    const pages = Math.ceil(searchStatus.count / searchPageSize);
    if (page < 1 || page > pages) return;
    const id = ++requestId;
    search.pendingPage = { id, page };
    setPageButtons(page, pages);
    if (search.fallback) void showFallbackPage(search, page);
    else send(search, { type: "page", id, searchId: search.id, page });
  }

  async function refresh(retrying = false) {
    if (loading || reload) return;
    const previous = data;
    loading = true;
    loadFailed = false;
    updateControls();
    if (!previous) setStatus("loading");
    try {
      const cache = retrying ? "reload" : undefined;
      const manifest: SearchManifest = await fetchJson(manifestUrl, cache ?? "no-cache");
      if (manifest.version !== searchManifestVersion) {
        requireReload();
        return;
      }
      validateSearchManifest(manifest);
      const next = previous?.manifest.generation === manifest.generation
        ? previous
        : { manifest, recent: await loadDetails(manifest.recent, searchPageSize, cache) };
      cancelSearch();
      stopWorker();
      if (next !== previous) {
        list.replaceChildren();
      }
      data = next;
      workerFailed = false;
      handleInput(cache);
    } catch {
      if (await hasNewSearchPage()) requireReload();
      else {
        loadFailed = true;
        if (!previous) setStatus("error");
      }
    } finally {
      loading = false;
      updateControls();
    }
  }

  query.addEventListener("compositionstart", () => {
    composing = true;
    cancelSearch();
  });
  query.addEventListener("compositionend", () => {
    composing = false;
    handleInput();
  });
  query.addEventListener("input", () => handleInput());
  code.addEventListener("change", () => handleInput());
  order.addEventListener("change", () => {
    try {
      localStorage.setItem(orderKey, order.value);
    } catch {
      // The current page can still use the chosen order.
    }
    handleInput();
  });
  previous.addEventListener("click", () => changePage(-1));
  next.addEventListener("click", () => changePage(1));
  retry.addEventListener("click", () => void refresh(true));
  document.addEventListener("interface-language", renderStatus);
  void refresh();
}
