import { setupSearch } from "./search-ui.ts";
import { english, japanese } from "./labels.ts";
import type { Label } from "./labels.ts";

const languageKey = "blog-interface-language";
const language = document.querySelector<HTMLSelectElement>("#ui-language")!;

function readLanguage() {
  try {
    const stored = localStorage.getItem(languageKey);
    if (stored === "ja" || stored === "en") return stored;
  } catch {
    // Browser storage can be disabled.
  }
  return /^ja(?:-|$)/i.test(navigator.language) ? "ja" : "en";
}

let labels = english;
const translate = (key: Label) => labels[key];
function localize(root: ParentNode) {
  for (const element of root.querySelectorAll<HTMLElement>("[data-i18n]")) {
    element.textContent = translate(element.dataset.i18n as Label);
  }
  for (const element of root.querySelectorAll<HTMLElement>("[data-i18n-aria]")) {
    element.setAttribute("aria-label", translate(element.dataset.i18nAria as Label));
  }
}

function setLanguage(value: string) {
  language.value = value;
  labels = value === "ja" ? japanese : english;
  document.documentElement.lang = value;
  localize(document);
  document.dispatchEvent(new Event("interface-language"));
}

language.addEventListener("change", () => {
  setLanguage(language.value);
  try {
    localStorage.setItem(languageKey, language.value);
  } catch {
    // The current page can still use the chosen language.
  }
});

setLanguage(readLanguage());

const theme = document.querySelector<HTMLSelectElement>("#theme")!;
function setTheme(value: string) {
  theme.value = ["light", "dark"].includes(value) ? value : "system";
  document.documentElement.dataset.theme = theme.value;
}
try { setTheme(localStorage.getItem("archive-theme") ?? "system"); }
catch { setTheme("system"); }
theme.addEventListener("change", () => {
  setTheme(theme.value);
  try { localStorage.setItem("archive-theme", theme.value); }
  catch { /* The selected theme still applies to this page. */ }
});

setupSearch(document.querySelector("main")!, translate);
