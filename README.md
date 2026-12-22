# ChatGPT Finder

Builds a private static search site from ChatGPT exports with Node.js 22.18 or later on the Node.js 22 release line. Extract the export into `archive/` so `archive/export_manifest.json` is present.

```sh
npm ci
npm run build
npm run preview -- --host 127.0.0.1
```

Open [the local preview](http://127.0.0.1:4173/) with JavaScript enabled. Finder opens with recent conversations. Search titles, headings, first questions, and message text, with the option to include code. Click a title to open the original conversation in a new ChatGPT tab or use **Copy URL** to copy its address. Finder keeps the query, sort order, current results page, and scroll position when opening ChatGPT. ChatGPT controls access to the conversation, including login and deletion.

The site supports Japanese and English and system, light, and dark themes. Old Viewer links with a conversation or message fragment open the regular search screen.

For subsequent use, run `npm run preview` to serve the existing `dist/`. The preview listens on all IPv4 interfaces (`0.0.0.0`) by default. Pass `--host 127.0.0.1` for local access and `--port 8080` to select a port. Run `npm run build` again to reflect changes to archives or source files. For a private static server under a subdirectory, set `site.basePath` in `site.config.ts` before building. With `site.basePath = "/private/archive/"`, open `/private/archive/`. Set `site.title` there to change the title.

Run `npm run check` for type checking, `npm test` for automated verification, or `npm run clean` to remove the build output and caches. Tests use synthetic data and temporary build directories. The browser tests run in every enabled search browser.

On Linux, `npm run build`, `npm run clean`, and `npm run deploy` require util-linux `flock` on `PATH`. These commands share a lock. If a build is forcibly terminated on Linux, the next command that holds the lock recovers any previous output left mid-replacement and removes abandoned build work.

Keep the input, output, and caches private. Search shards and first-question excerpts may contain personal information.

## Archive inputs

For a single export, place its manifest at `archive/export_manifest.json`. To combine exports, extract each into its own immediate child directory, such as `archive/personal/export_manifest.json` and `archive/work/export_manifest.json`. Folder names can include spaces and Japanese characters. A single child export also works. Choose one layout per build. A root export can still contain its own manifest-listed subdirectories, such as `sites/`.

The build reads ChatGPT conversations from files listed under the manifest's `conversations.json` entry. It ignores Codex data, leaves the export intact, and preserves the previous output if there is no ChatGPT conversation file. Every copy from a separate export receives its own search entry, including copies with identical content. Each copy links to the original conversation ID in ChatGPT.

## Search data

The full-text index covers the conversation path selected at export time. Finder shows the 20 most recent conversations for an empty query and up to 20 matches per results page. A result shows its title and up to 160 characters from its first question, with matching text highlighted. Multiple terms must all match, and only the last term can match a prefix. The default sort is **Full-text first**. **Title first** and **Relevance** are also available, and the browser saves the selected sort.

The build extracts searchable text from Markdown and [rich ChatGPT content](docs/rich-content.md). It publishes `dist/index.html`, `dist/assets/` for JavaScript, CSS, and ICU4X, `dist/search/` for MiniSearch indexes and result metadata, and `dist/_headers` for delivery. Index shards use a 256 KiB threshold measured in UTF-8 bytes. A shard can exceed the threshold when one term needs more space. The build reports the uncompressed JSON size and the total size of `dist/` in MiB.

## Browser caching

`npm run build` writes `dist/_headers` for [Cloudflare Pages static assets](https://developers.cloudflare.com/pages/configuration/headers/), with URL rules scoped to `site.basePath`. `npm run preview` applies the same cache policy and responds with `304 Not Modified` when the browser revalidates an unchanged file using its `ETag`.

Search files are UTF-8 JSON served as `application/json`. Preview negotiates gzip during HTTP transfer, and Cloudflare Pages applies its [automatic compression](https://developers.cloudflare.com/pages/configuration/serving-pages/) when supported. Deploy the entire rebuilt `dist/` together so the site and the search index use the same format.

| Files | Browser cache policy |
| --- | --- |
| Content-hashed search files and JavaScript chunks | Reuse for one year |
| ICU4X files | Reuse for one day |
| `index.html`, CSS, `site.js`, `search-worker.js`, and `search/manifest.json` | Revalidate before each reuse |

Personal data can remain in the browser's private cache, including files that require revalidation. Clearing the browser cache removes those browser-cached copies.

## Deploy to Cloudflare Pages

Create a Pages project, configure Cloudflare Access, and copy `deploy.config.example.json` to `deploy.config.json`. Fill in your account ID, project name, and branch, then run `npm run deploy -- --dry-run` to validate locally. `npm run deploy` builds and uploads the site, including search data that can contain personal information, without confirmation. See the [deployment guide](docs/deployment.md) for setup and options.

## Search browsers

The default build segments conversations with Chromium, WebKitGTK, and ICU4X. On Linux, the default configuration requires Chromium (`chromium` or `chromium-browser`), WebKitGTK's `MiniBrowser`, and `Xvfb`. Install the distribution package that provides `MiniBrowser`, often a WebKitGTK development package. ICU4X is always included in the build.

Configure `search` in `site.config.ts`. Google Chrome (`google-chrome` or `google-chrome-stable`) and Firefox (`firefox`) are disabled by default and can be enabled independently through `search.browsers.chrome` and `search.browsers.firefox`. Set each `search.browsers` entry to `true` to auto-detect it, `false` to disable it, or an executable path such as `"/opt/google/chrome/google-chrome"`. The build requires at least one enabled browser and checks that every enabled executable is available. If WebKitGTK is enabled, `Xvfb` must be on `PATH`. A failed build preserves the previous `dist/`.

Set `search.concurrency` to limit simultaneous browsers and `search.timeout` to set startup and per-batch deadlines in milliseconds. The builder processes at most 96 conversations or 2 MiB of searchable text per work batch, and transfers uncached text in requests targeting 1 MiB. A larger conversation travels on its own.

The build combines vocabulary from the enabled browsers and ICU4X, keeping the highest count per word and field. It reuses per-conversation results in `.cache/search/` for unchanged searchable content and segmenter versions. Entries for disabled browsers remain available when those browsers are re-enabled. After a successful build it removes entries for deleted or renamed conversations, including entries from disabled browsers. Use `npm run build -- --refresh-search-cache` to regenerate results for all enabled browsers and ICU4X. Setting `search.cache` to `false` bypasses cache reads, writes, and cleanup.

Finder uses separate title, text, and code indexes. Title matches can appear while the full-text search runs. Visitors use their browser's own `Intl.Segmenter` when available and load ICU4X on the first search otherwise. Serve `assets/icu/icu_capi.wasm` with `Content-Type: application/wasm`. If full-text search fails temporarily, visitors can continue searching titles and use **Retry** to restore full-text and code search.
