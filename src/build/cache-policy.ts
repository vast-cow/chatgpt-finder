import { searchKinds, searchManifestFile } from "../search/types.ts";

export const headersFile = "_headers";
export const revalidate = "private, no-cache";

const oneYear = "private, max-age=31536000, immutable";
const oneDay = "private, max-age=86400";
const gzipOneYear = `${oneYear}, no-transform`;
const gzipRevalidate = `${revalidate}, no-transform`;

const searchStems = ["recent", "details", ...searchKinds];
const chunkStems = ["chunk", "title-search"];

const rules = [
  {
    patterns: searchStems.map((stem) => `search/${stem}-:hash.json.gz`),
    match: new RegExp(`^search/(?:${searchStems.join("|")})-[a-f0-9]{16}\\.json\\.gz$`),
    cacheControl: gzipOneYear,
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
  return rules.find(({ match }) => match.test(file))?.cacheControl ??
    (file.endsWith(".json.gz") ? gzipRevalidate : revalidate);
}

export function pagesHeaders(basePath: string): string {
  const defaults = `${basePath}*\n  Cache-Control: ${revalidate}`;
  const overrides = [...rules, { patterns: [`search/${searchManifestFile}`], cacheControl: gzipRevalidate }]
    .flatMap(({ patterns, cacheControl }) => patterns.map((pattern) => {
      const gzip = pattern.endsWith(".json.gz") ? "\n  Content-Type: application/gzip\n  ! Content-Encoding" : "";
      return `${basePath}${pattern}\n  ! Cache-Control\n  Cache-Control: ${cacheControl}${gzip}`;
    }));
  return [defaults, ...overrides].join("\n\n") + "\n";
}
