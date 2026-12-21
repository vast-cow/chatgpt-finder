import { english } from "../client/labels.ts";
import { searchOrderLabels } from "../client/search-results.ts";
import { searchManifestFile } from "../search/types.ts";
import { escapeHtml as h } from "./html.ts";
import { label, publicPath } from "./shared.ts";

function searchPage(base: URL) {
  const orders = Object.entries(searchOrderLabels).map(([value, key]) =>
    `<option value="${value}" data-i18n="${key}">${english[key]}</option>`).join("");
  return `<main id="main-content" class="finder" data-manifest="${h(publicPath(base, `/search/${searchManifestFile}`))}">
  <div class="search-controls" role="search">
    <label class="search-label" for="search-query" data-i18n="searchQuery">Search conversations</label>
    <input id="search-query" type="search" autocomplete="off">
    <div class="search-options">
      <label><input id="search-code" type="checkbox"> ${label("includeCode")}</label>
      <label>${label("sortOrder")} <select id="search-order">${orders}</select></label>
    </div>
  </div>
  <div id="search-limited" role="status" data-i18n="searchLimited" hidden>${english.searchLimited}</div>
  <div id="search-unavailable" role="status" data-i18n="searchUnavailable" hidden>${english.searchUnavailable}</div>
  <div id="search-status" role="status" aria-live="polite"></div>
  <button type="button" id="search-retry" data-i18n="retry" hidden>Retry</button>
  <ol id="search-results" class="search-results" tabindex="-1" role="list"></ol>
  <div id="copy-status" class="visually-hidden" role="status"></div>
  <div class="search-footer">
    <div id="search-page-count" class="page-count" role="status" hidden></div>
    <nav id="search-pagination" data-i18n-aria="searchPagination" aria-label="Search results pages" hidden>
      <button type="button" id="search-previous" data-i18n="searchPrevious" aria-controls="search-results">Previous</button>
      <button type="button" id="search-next" data-i18n="searchNext" aria-controls="search-results">Next</button>
    </nav>
  </div>
</main>`;
}

export function finderPage(base: URL, title: string, revision: string) {
  const path = (value: string) => h(publicPath(base, value));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<meta name="finder-data-revision" content="${h(revision)}">
<title>${h(title)}</title>
<link rel="stylesheet" href="${path("/assets/site.css")}">
<script type="module" src="${path("/assets/site.js")}"></script>
</head>
<body>
<a class="skip-link" href="#main-content" data-i18n="skip">Skip to content</a>
<header class="site-header"><div class="header-inner">
  <h1 class="site-name">${h(title)}</h1>
  <div class="header-actions">
    <select id="theme" aria-label="Theme" data-i18n-aria="theme">
      <option value="system" data-i18n="systemTheme">System</option>
      <option value="light" data-i18n="lightTheme">Light</option>
      <option value="dark" data-i18n="darkTheme">Dark</option>
    </select>
    <select id="ui-language" aria-label="Interface language" data-i18n-aria="uiLanguage">
      <option value="en" lang="en">English</option><option value="ja" lang="ja">日本語</option>
    </select>
  </div>
</div></header>
<noscript><p class="finder">${english.enableJavaScript}</p></noscript>
${searchPage(base)}
</body></html>`;
}
