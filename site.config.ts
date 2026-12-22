export const site = {
  title: "ChatGPT Finder",
  previewUrl: "http://127.0.0.1:4173/",
  basePath: "/",
};

export const search: {
  browsers: Record<"chrome" | "chromium" | "firefox" | "webkitgtk", boolean | string>;
  concurrency: number;
  timeout: number;
  cache: boolean;
} = {
  browsers: {
    chrome: false,
    chromium: true,
    firefox: false,
    webkitgtk: true,
  },
  concurrency: 4,
  timeout: 30_000,
  cache: true,
};

export function siteBase(config = site): URL {
  if (!/^\/(?:[\w.-]+\/)*$/.test(config.basePath) || /(?:^|\/)\.{1,2}\//.test(config.basePath)) {
    throw new Error("The site base path must start and end with a slash.");
  }
  return new URL(config.basePath, config.previewUrl);
}
