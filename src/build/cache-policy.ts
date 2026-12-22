import { searchKinds } from "../search/types.ts";

export const headersFile = "_headers";
export const revalidate = "private, no-cache";

const oneYear = "private, max-age=31536000, immutable";
const oneDay = "private, max-age=86400";

const searchStems = ["recent", "details", ...searchKinds];
const chunkStems = ["chunk", "title-search"];

const rules = [
  {
    patterns: searchStems.map((stem) => `search/${stem}-:hash.json`),
    match: new RegExp(`^search/(?:${searchStems.join("|")})-[a-f0-9]{16}\\.json$`),
    cacheControl: oneYear,
  },
  {
    patterns: chunkStems.map((stem) => `assets/${stem}-:hash.js`),
    match: new RegExp(`^assets/(?:${chunkStems.join("|")})-[A-Z0-9]{8}\\.js$`),
    cacheControl: oneYear,
  },
  {
    patterns: ["assets/icu/*"],
    match: /^assets\/icu\//,
    cacheControl: oneDay,
  },
];

export function cacheControlFor(file: string): string {
  return rules.find(({ match }) => match.test(file))?.cacheControl ?? revalidate;
}

export function pagesHeaders(basePath: string): string {
  const defaults = `${basePath}*\n  Cache-Control: ${revalidate}`;
  const overrides = rules.flatMap(({ patterns, cacheControl }) => patterns.map((pattern) =>
    `${basePath}${pattern}\n  ! Cache-Control\n  Cache-Control: ${cacheControl}`));
  return [defaults, ...overrides].join("\n\n") + "\n";
}
