import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, rm, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { searchManifestVersion } from "../src/search/types.ts";
import { createBuildFixture } from "./build-fixture.ts";

const example = fileURLToPath(new URL("../deploy.config.example.json", import.meta.url));
const installed = fileURLToPath(new URL("../node_modules/", import.meta.url));
const accountId = "0123456789abcdef0123456789abcdef";
const overrideId = "f".repeat(32);
const envId = "e".repeat(32);
const projectName = "my-chatgpt-finder";
const preview = "https://preview.my-chatgpt-finder.pages.dev";
const dry = ["--dry-run", "--skip-build"];
const listArgs = ["pages", "project", "list", "--json"];
const index = "title-0123456789abcdef.json";
const manifest = {
  version: searchManifestVersion, generation: "0123456789abcdef", recent: "recent-0123456789abcdef.json",
  details: ["details-0123456789abcdef.json"],
  title: [{ start: "finder", end: null, file: index, size: 2 }], text: [], code: [],
};

async function fixture(t: TestContext, withOutput = true) {
  const build = await createBuildFixture(t);
  const { directory, output } = build;
  const dependencies = join(directory, "node_modules");
  const wrangler = join(dependencies, "wrangler");
  const config = join(directory, "deploy.config.json");
  const log = join(directory, "wrangler.log");
  await unlink(dependencies);
  await mkdir(join(wrangler, "bin"), { recursive: true });
  const packages = await readdir(installed);
  await Promise.all(packages.filter((name) => !name.startsWith(".") && name !== "wrangler")
    .map((name) => symlink(join(installed, name), join(dependencies, name), "junction")));
  await writeFile(join(wrangler, "package.json"), '{"name":"wrangler","type":"commonjs"}');
  await writeFile(join(wrangler, "bin/wrangler.js"), `
    const { appendFileSync, readFileSync } = require("node:fs");
    const { spawnSync } = require("node:child_process");
    const args = process.argv.slice(2);
    const list = args[1] === "project";
    appendFileSync("wrangler.log", JSON.stringify({ args, accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
      stdin: readFileSync(0, "utf8") }) + "\\n");
    if (process.env.FINDER_WRANGLER_FAIL === args[1]) process.exit(7);
    if (list) console.log(process.env.FINDER_WRANGLER_LIST ?? ${JSON.stringify(JSON.stringify([
      { "Project Name": projectName }, { "Project Name": "another-finder" },
    ]))});
    else {
      if (process.env.FINDER_WRANGLER_CHECK_LOCK) {
        for (const script of ["main", "clean"]) {
          const result = spawnSync(process.execPath, ["src/build/" + script + ".ts"], { encoding: "utf8" });
          if (result.status !== 1 || !result.stderr.includes("Deployments also hold the build lock")) process.exit(8);
        }
      }
      console.log("Deployment URL: ${preview}");
    }
  `);
  await writeFile(config, await readFile(example));
  if (withOutput) {
    await Promise.all([mkdir(join(output, "assets/icu"), { recursive: true }), mkdir(join(output, "search"), { recursive: true })]);
    const files = ["index.html", "_headers", "assets/site.css", "assets/site.js", "assets/search-worker.js",
      "assets/icu/tokenize.js", "assets/icu/icu_capi.wasm", "assets/icu/LICENSE.txt",
      ...[manifest.recent, ...manifest.details, index].map((file) => `search/${file}`)];
    await Promise.all(files.map((file) => writeFile(join(output, file), "{}")));
    await writeFile(join(output, "search/manifest.json"), JSON.stringify(manifest));
  }
  return {
    ...build, config, log,
    run(args: string[], env: NodeJS.ProcessEnv = {}) {
      const result = spawnSync(process.execPath, ["src/build/deploy.ts", ...args], {
        cwd: directory, env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: undefined, ...env },
        input: "unexpected input\n", encoding: "utf8", timeout: 60_000,
      });
      assert.ifError(result.error);
      return result;
    },
    async calls() {
      const contents = await readFile(log, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return "";
      });
      return contents.trim().split("\n").filter(Boolean).map((call) => JSON.parse(call));
    },
  };
}

function failure(result: { status: number | null; stderr: string }, expected: RegExp) {
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, expected);
}

test("deployment validates configuration and resolves arguments, file, and environment in order", async (t) => {
  const { config, run, calls } = await fixture(t);
  const fromFile = run(dry, { CLOUDFLARE_ACCOUNT_ID: envId });
  assert.equal(fromFile.status, 0, fromFile.stderr);
  assert.match(fromFile.stdout, new RegExp(`${projectName} · branch main · account ${accountId}`));
  const override = run([...dry, "--account-id", overrideId, "--project-name", "another-finder", "--branch", "preview/test"],
    { CLOUDFLARE_ACCOUNT_ID: envId });
  assert.equal(override.status, 0, override.stderr);
  assert.match(override.stdout, new RegExp(`another-finder · branch preview/test · account ${overrideId}`));

  await rm(config);
  const args = [...dry, "--project-name", projectName, "--branch", "main"];
  const fromEnv = run(args, { CLOUDFLARE_ACCOUNT_ID: envId });
  assert.equal(fromEnv.status, 0, fromEnv.stderr);
  assert.match(fromEnv.stdout, new RegExp(`account ${envId}`));
  assert.equal(run([...args, "--account-id", accountId]).status, 0);
  failure(run(args), /Missing required deployment setting accountId/);
  failure(run([...dry, "--account-id", accountId]), /Missing required deployment setting projectName/);
  failure(run([...dry, "--account-id", accountId, "--project-name", projectName]), /Missing required deployment setting branch/);
  failure(run([...args, "--account-id", "123"]), /accountId must be/);
  failure(run([...args, "--bogus"]), /Unknown option/);

  for (const [source, expected] of [
    ['{"branch":"main",}', /valid JSON/],
    ['{"branch": /* no comments */ "main"}', /valid JSON/],
    ['[]', /JSON object/],
    ['{"projectName":12}', /projectName must be/],
    ['{"branch":null}', /branch must be/],
    ['{"branch":"bad branch"}', /branch must be/],
    ['{"branch":"   "}', /branch must be/],
    ['{"accountId":""}', /accountId must be/],
    ['{"projectName":"Upper_case"}', /projectName must be/],
    ['{"apiToken":"example"}', /Unknown setting "apiToken"/],
    ['{"__proto__":{}}', /Unknown setting "__proto__"/],
  ] as const) {
    await writeFile(config, source);
    failure(run([...args, "--account-id", accountId]), expected);
  }
  await writeFile(config, '{"projectName":"my-chatgpt-finder","branch":"main"}');
  assert.equal(run(dry, { CLOUDFLARE_ACCOUNT_ID: envId }).status, 0);
  await writeFile(config, "{");
  const help = run(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: npm run deploy/);
  assert.deepEqual(await calls(), []);
});

test("dry run validates the build output and Cloudflare Pages limits without invoking Wrangler", async (t) => {
  const { output, run, calls, directory } = await fixture(t);
  const good = run(dry);
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /12 files/);
  assert.match(good.stdout, /Dry run complete/);

  const config = join(directory, "site.config.ts");
  const site = await readFile(config, "utf8");
  await writeFile(config, site + '\nsite.basePath = "/private/";\n');
  failure(run(dry), /requires site.basePath/);
  await writeFile(config, site);

  const manifestFile = join(output, "search/manifest.json");
  await writeFile(manifestFile, '{"version":0}');
  failure(run(dry), /Invalid search manifest/);
  await writeFile(manifestFile, JSON.stringify(manifest));
  const shard = join(output, "search", index);
  await writeFile(shard, "{}");
  await truncate(shard, 25 * 1024 * 1024 + 1);
  failure(run(dry), /25 MiB/);
  await truncate(shard, 25 * 1024 * 1024);
  failure(run(dry), /does not match its manifest size/);
  await rm(shard);
  failure(run(dry), /required output file dist\/search\/title-/);
  await writeFile(shard, "{}");

  const extra = join(output, "extra");
  await mkdir(extra);
  for (let index = 0; index < 20_000 - 12; index += 256) {
    const count = Math.min(256, 20_000 - 12 - index);
    await Promise.all(Array.from({ length: count }, (_, offset) => writeFile(join(extra, String(index + offset)), "")));
  }
  const maxFile = join(extra, "0");
  await truncate(maxFile, 25 * 1024 * 1024);
  const atLimit = run(dry);
  assert.equal(atLimit.status, 0, atLimit.stderr);
  assert.match(atLimit.stdout, /20,000 files/);
  await writeFile(join(extra, "too-many"), "");
  failure(run(dry), /20,000-file Pages limit/);
  await rm(extra, { recursive: true });

  await rm(join(output, "index.html"));
  failure(run(dry), /required output file dist\/index\.html/);
  await rm(output, { recursive: true });
  failure(run(dry), /No dist\/ directory/);
  assert.deepEqual(await calls(), []);
});

test("deployment checks the project, holds the build lock, and forwards the URL", async (t) => {
  const { archive, output, run, calls, log } = await fixture(t);
  const args = ["--skip-build", "--account-id", overrideId, "--project-name", "another-finder", "--branch", "staging"];
  const deploy = run(args, { FINDER_WRANGLER_CHECK_LOCK: "1" });
  assert.equal(deploy.status, 0, deploy.stderr);
  assert.match(deploy.stdout, /personal information.*without confirmation/);
  assert.ok(deploy.stdout.includes(preview));
  const call = (args: string[], id = overrideId) => ({ args, accountId: id, stdin: "" });
  assert.deepEqual(await calls(), [call(listArgs), call(["pages", "deploy", "dist", "--project-name", "another-finder", "--branch", "staging"])]);

  await rm(log);
  failure(run(args, { FINDER_WRANGLER_LIST: "[]" }), /Pages project another-finder was not found/);
  failure(run(args, { FINDER_WRANGLER_LIST: "unexpected output" }), /returned invalid JSON/);
  failure(run(args, { FINDER_WRANGLER_FAIL: "project" }), /project list failed \(exit code 7\)/);
  assert.deepEqual(await calls(), [call(listArgs), call(listArgs), call(listArgs)]);

  await rm(log);
  failure(run(args, { FINDER_WRANGLER_FAIL: "deploy" }), /pages deploy failed \(exit code 7\)/);
  assert.equal((await calls()).length, 2);

  await rm(log);
  await writeFile(join(archive, "export_manifest.json"), "[");
  failure(run([]), /export_manifest\.json/);
  assert.deepEqual(await calls(), [call(listArgs, accountId)]);
  assert.equal(await readFile(join(output, "index.html"), "utf8"), "{}");
});

test("dry run builds and validates a synthetic archive under the same lock", { timeout: 65_000 }, async (t) => {
  const { run, writeChat, archive, codex, calls } = await fixture(t, false);
  await writeChat("deployment", "A synthetic conversation for the deployment build.");
  await rm(codex, { recursive: true });
  await writeFile(join(archive, "export_manifest.json"), JSON.stringify({
    logical_files: { "conversations.json": { files: ["chatgpt/deployment.json"] } },
  }));
  const result = run(["--dry-run"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Built 1 ChatGPT conversations/);
  assert.match(result.stdout, /Dry run complete/);
  assert.deepEqual(await calls(), []);
});
