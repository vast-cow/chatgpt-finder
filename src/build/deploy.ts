import { spawn } from "node:child_process";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { site } from "../../site.config.ts";
import { validateSearchManifest } from "../search/manifest.ts";
import { searchKinds, searchManifestFile } from "../search/types.ts";
import type { SearchManifest } from "../search/types.ts";
import { headersFile } from "./cache-policy.ts";
import { output, root, runBuildOperation } from "./operation.ts";

interface DeployConfig {
  accountId: string;
  projectName: string;
  branch: string;
}

const configFile = "deploy.config.json";
const validators: Record<keyof DeployConfig, [pattern: RegExp, expected: string]> = {
  accountId: [/^[a-fA-F0-9]{32}$/u, "a 32-digit hexadecimal Cloudflare account ID"],
  projectName: [/^[a-z0-9][a-z0-9-]*$/u, "a Pages project name using lowercase letters, digits, and hyphens"],
  branch: [/^(?!-)[^\s\p{Cc}]+$/u, "a branch name without whitespace, control characters, or a leading hyphen"],
};

function validateSetting(key: keyof DeployConfig, value: unknown) {
  const [pattern, expected] = validators[key];
  if (value === undefined) throw new Error(`Missing required deployment setting ${key}.`);
  if (typeof value !== "string" || !pattern.test(value)) throw new Error(`${key} must be ${expected}.`);
  return value;
}

async function readConfig(): Promise<Partial<DeployConfig>> {
  let source: string;
  try {
    source = await readFile(join(root, configFile), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new Error(`${configFile} must contain valid JSON.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${configFile} must contain a JSON object.`);
  }
  const config: Partial<DeployConfig> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!Object.hasOwn(validators, key)) throw new Error(`Unknown setting ${JSON.stringify(key)} in ${configFile}.`);
    const setting = key as keyof DeployConfig;
    config[setting] = validateSetting(setting, value);
  }
  return config;
}

const maxFiles = 20_000;
const mib = 1024 * 1024;
const maxFileSize = 25 * mib;
const manifestPath = `search/${searchManifestFile}`;
const requiredFiles = [
  "index.html", headersFile, "assets/site.css", "assets/site.js", "assets/search-worker.js",
  "assets/icu/tokenize.js", "assets/icu/icu_capi.wasm", "assets/icu/LICENSE.txt", manifestPath,
];

async function validateOutput(signal: AbortSignal) {
  const directory = await lstat(output).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!directory?.isDirectory()) throw new Error("No dist/ directory found. Run a build before using --skip-build.");

  const files = new Map<string, number>();
  let bytes = 0;
  async function scan(prefix: string) {
    for (const entry of await readdir(join(output, prefix), { withFileTypes: true })) {
      signal.throwIfAborted();
      const path = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        await scan(`${path}/`);
      } else {
        const info = await lstat(join(output, path));
        if (!info.isFile()) throw new Error(`dist/${path} must be a regular file.`);
        if (info.size > maxFileSize) throw new Error(`dist/${path} exceeds the 25 MiB Pages file size limit.`);
        if (files.size === maxFiles) throw new Error("dist/ exceeds the 20,000-file Pages limit.");
        files.set(path, info.size);
        bytes += info.size;
      }
    }
  }
  await scan("");
  function requiredSize(path: string) {
    const size = files.get(path);
    if (!size) throw new Error(`Missing or empty required output file dist/${path}.`);
    return size;
  }
  for (const path of requiredFiles) requiredSize(path);
  let manifest: SearchManifest;
  try {
    const source = await readFile(join(output, manifestPath), { encoding: "utf8", signal });
    manifest = JSON.parse(source) as SearchManifest;
    validateSearchManifest(manifest);
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(`Invalid search manifest in dist/${manifestPath}.`, { cause: error });
  }
  for (const file of [manifest.recent, ...manifest.details]) requiredSize(`search/${file}`);
  for (const kind of searchKinds) {
    for (const { file, size } of manifest[kind]) {
      if (requiredSize(`search/${file}`) !== size) throw new Error(`dist/search/${file} does not match its manifest size.`);
    }
  }
  return { count: files.size, bytes };
}

function runWrangler(args: string[], accountId: string, signal: AbortSignal, capture = false) {
  const executable = fileURLToPath(new URL("bin/wrangler.js", import.meta.resolve("wrangler/package.json")));
  return new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [executable, ...args], {
      cwd: root,
      env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId },
      signal,
      stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
    });
    let stdout = "";
    let failure: Error | undefined;
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.on("error", (error) => { failure = error; });
    // Wait for the child to close after cancellation before releasing the build lock.
    child.on("close", (code, exitSignal) => {
      if (signal.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else if (code === 0) resolve(stdout);
      else reject(new Error(`Wrangler ${args.slice(0, capture ? 3 : 2).join(" ")} failed (${exitSignal ?? `exit code ${code}`}).`));
    });
  });
}

async function checkProject({ accountId, projectName }: DeployConfig, signal: AbortSignal) {
  const stdout = await runWrangler(["pages", "project", "list", "--json"], accountId, signal, true);
  let projects: unknown;
  try {
    projects = JSON.parse(stdout);
  } catch {
    throw new Error("Wrangler pages project list returned invalid JSON.");
  }
  if (!Array.isArray(projects) || !projects.every((project) => typeof project?.["Project Name"] === "string")) {
    throw new Error("Wrangler pages project list returned an invalid project list.");
  }
  if (!projects.some((project) => project["Project Name"] === projectName)) {
    throw new Error(`Pages project ${projectName} was not found in account ${accountId}. Create it before deploying.`);
  }
}

async function deploy() {
  const { values } = parseArgs({ options: {
    "account-id": { type: "string" },
    "project-name": { type: "string" },
    branch: { type: "string" },
    "skip-build": { type: "boolean" },
    "dry-run": { type: "boolean" },
    help: { type: "boolean" },
  } });
  if (values.help) {
    console.log(`Usage: npm run deploy -- [options]

Deploy dist/ to an existing Cloudflare Pages project. Target options override ${configFile}.

  --account-id <ID>      Cloudflare account ID (fallback: CLOUDFLARE_ACCOUNT_ID)
  --project-name <NAME>  Pages project name
  --branch <BRANCH>      Target branch
  --skip-build           Use the existing dist/ directory
  --dry-run              Validate locally without contacting Cloudflare
  --help                 Show this help`);
    return;
  }

  const file = await readConfig();
  const config: DeployConfig = {
    accountId: validateSetting("accountId", values["account-id"] ?? file.accountId ?? process.env.CLOUDFLARE_ACCOUNT_ID),
    projectName: validateSetting("projectName", values["project-name"] ?? file.projectName),
    branch: validateSetting("branch", values.branch ?? file.branch),
  };
  if (site.basePath !== "/") throw new Error('Cloudflare Pages deployment requires site.basePath = "/".');

  const { accountId, projectName, branch } = config;
  const dry = values["dry-run"];
  await runBuildOperation("Deploy", async (signal) => {
    if (!dry) await checkProject(config, signal);
    if (!values["skip-build"]) {
      const { buildSite } = await import("./main.ts");
      await buildSite(signal);
    }
    const { count, bytes } = await validateOutput(signal);
    signal.throwIfAborted();
    console.log(`Cloudflare Pages target: ${projectName} · branch ${branch} · account ${accountId}`);
    console.log(`dist/: ${count.toLocaleString("en")} files · ${bytes.toLocaleString("en")} bytes (${(bytes / mib).toFixed(2)} MiB)`);
    console.log("The search index can contain personal information. Deployment uploads it without confirmation.");
    if (dry) console.log("Dry run complete. No files were uploaded.");
    else await runWrangler(["pages", "deploy", "dist", "--project-name", projectName, "--branch", branch], accountId, signal);
  });
}

await deploy().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
