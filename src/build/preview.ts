import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isIP, isIPv6 } from "node:net";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzip } from "node:zlib";
import { parseArgs, promisify } from "node:util";
import { siteBase } from "../../site.config.ts";
import { cacheControlFor, revalidate } from "./cache-policy.ts";

const preview = siteBase();
let host = "0.0.0.0";
let port = Number(preview.port) || 4173;
try {
  const { values } = parseArgs({ options: { host: { type: "string" }, port: { type: "string" } } });
  if (values.host !== undefined) {
    if (!isIP(values.host)) {
      throw new Error("--host must be an IPv4 or IPv6 address.");
    }
    host = values.host;
  }
  if (values.port !== undefined) {
    port = Number(values.port);
    if (!/^\d+$/.test(values.port) || port < 1 || port > 65535) {
      throw new Error("--port must be an integer from 1 to 65535.");
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
preview.port = String(port);

const directory = fileURLToPath(new URL("../../dist/", import.meta.url));
const index = await stat(join(directory, "index.html")).catch(() => undefined);
if (!index?.isFile()) {
  console.error('No build found. Run "npm run build" first.');
  process.exit(1);
}

const basePath = preview.pathname;
const compress = promisify(gzip);
const mediaTypes: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",

};

function fileFor(path: string) {
  if (!path.startsWith(basePath)) return;
  let segments: string[];
  try {
    segments = path.slice(basePath.length).split("/").map(decodeURIComponent);
  } catch {
    return;
  }
  if (segments.some((segment) => segment === "." || segment === ".." || /[\/\\\0]/.test(segment))) return;
  const file = segments.join("/").replace(/\/{2,}/g, "/").replace(/^\//, "");
  if (!file || file === "index.html") return "index.html";
  if (file.startsWith("assets/") || file.startsWith("search/")) return file;
}

function sendNotModified(request: IncomingMessage, response: ServerResponse, hash?: string): boolean {
  const tag = hash && `"${hash}"`;
  if (tag) response.setHeader("ETag", `W/${tag}`);
  const condition = request.headers["if-none-match"]?.trim() ?? "";
  const candidates = condition.matchAll(/(?:^|,)\s*(?:W\/)?("[^"]*")\s*(?=,|$)/g);
  if (condition !== "*" && (!tag || ![...candidates].some(([, value]) => value === tag))) return false;
  response.writeHead(304).end();
  return true;
}

async function respond(request: IncomingMessage, response: ServerResponse) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" }).end();
    return;
  }
  const path = (request.url ?? "/").split("?", 1)[0];
  const file = fileFor(path);
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cache-Control", revalidate);
  let contents = file ? await readFile(join(directory, file)).catch((error: NodeJS.ErrnoException) => {
    if (["ENOENT", "ENOTDIR", "EISDIR"].includes(error.code ?? "")) return;
    throw error;
  }) : undefined;
  const precompressed = file?.endsWith(".json.gz");
  if (!precompressed || !contents) response.setHeader("Vary", "Accept-Encoding");
  if (file && contents) {
    response.setHeader("Cache-Control", cacheControlFor(file));
    if (sendNotModified(request, response, createHash("sha256").update(contents).digest("hex"))) return;
  } else {
    response.writeHead(404).end();
    return;
  }
  const extension = extname(file);
  response.setHeader("Content-Type", precompressed ? "application/gzip" : mediaTypes[extension] ?? "application/octet-stream");
  if (!precompressed && contents.byteLength > 512 && /(?:^|,\s*)gzip(?:\s*;\s*q=(?!0(?:\.0*)?(?:\s*,|$))[\d.]+)?(?:\s*,|$)/i.test(request.headers["accept-encoding"] ?? "")) {
    contents = await compress(contents);
    response.setHeader("Content-Encoding", "gzip");
  }
  response.setHeader("Content-Length", contents.byteLength);
  response.end(request.method === "HEAD" ? undefined : contents);
}

const server = createServer((request, response) => {
  void respond(request, response).catch((error: unknown) => {
    console.error(error);
    if (!response.headersSent) {
      response.removeHeader("ETag");
      response.writeHead(500, { "Cache-Control": revalidate });
    }
    response.end();
  });
});
server.listen(port, host, () => {
  if (host.includes("%")) {
    console.log(`Preview listening on [${host}]:${port}`);
    return;
  }
  if (host !== "0.0.0.0") {
    preview.hostname = isIPv6(host) ? `[${host}]` : host;
    if (preview.hostname === "[::]") preview.hostname = "[::1]";
  }
  console.log(`Preview at ${preview.href} (listening on ${host})`);
});
