import { spawn, spawnSync } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import type { TestContext } from "node:test";
import { parse } from "yaml";
import type { SearchConfig } from "../src/search/browsers.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

export async function readGzip(path: string): Promise<string> {
  return gunzipSync(await readFile(path)).toString("utf8");
}

export function chatRecord(id: string, title: string, userText: string, answer?: string, timestamp = 1767225600) {
  const user = { parent: null, message: { author: { role: "user" }, content: { content_type: "text", parts: [userText] } } };
  const assistant = { parent: "user", message: { author: { role: "assistant" }, content: { content_type: "text", parts: [answer] } } };
  return {
    id, title, create_time: timestamp, update_time: timestamp, current_node: answer === undefined ? "user" : "assistant",
    mapping: { user, ...(answer === undefined ? {} : { assistant }) },
  };
}

export async function createBuildFixture(t: TestContext, includeConversations = false) {
  const directory = await mkdtemp(join(tmpdir(), "archive-build-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const archive = join(directory, "archive");
  const chatgpt = join(archive, "chatgpt");
  const codex = join(archive, "codex");
  const output = join(directory, "dist");
  const cache = join(directory, ".cache");
  const work = join(directory, "work");
  const config = await readFile(join(root, "site.config.ts"), "utf8");
  await Promise.all([
    cp(join(root, "src"), join(directory, "src"), { recursive: true }),
    symlink(join(root, "node_modules"), join(directory, "node_modules")),
    cp(join(root, "package.json"), join(directory, "package.json")),
    cp(join(root, "package-lock.json"), join(directory, "package-lock.json")),
    mkdir(chatgpt, { recursive: true }), mkdir(codex, { recursive: true }), mkdir(work),
    writeFile(join(directory, "site.config.ts"), config),
  ]);

  const extra: Record<string, { files: string[] }> = {};
  async function attachment(key: string, content: string | Buffer) {
    extra[key] = { files: [key] };
    await writeFile(join(archive, key), content);
  }
  async function writeChat(id: string, body: string, title = "Browser Search") {
    await writeFile(join(chatgpt, id + ".json"), JSON.stringify([chatRecord(id, title, body)]));
  }
  if (includeConversations) {
    const fixtures = join(root, "tests/fixtures/articles");
    for (const file of await readdir(fixtures)) {
      const source = await readFile(join(fixtures, file), "utf8");
      const [, frontMatter, body] = /^---\n([\s\S]*?)^---\n([\s\S]*)/m.exec(source)!;
      const fields = parse(frontMatter);
      const record = chatRecord(file.slice(0, -3), fields.title, fields.description, body,
        Date.parse(fields.pubDatetime) / 1000);
      await writeFile(join(chatgpt, file.slice(0, -3) + ".json"), JSON.stringify([record]));
    }
    await writeFile(join(chatgpt, "pagination.json"), JSON.stringify(Array.from({ length: 90 }, (_, index) =>
      chatRecord(`older-${index}`, `Older conversation ${index}`, "An older item", undefined, 1700000000 - index))));
  }

  function writeManifest() {
    const files = (folder: string) => {
      const names = readdirSync(join(archive, folder)).filter((name) => name.endsWith(".json"));
      if (!names.length) {
        const empty = "empty.json";
        writeFileSync(join(archive, folder, empty), "[]");
        names.push(empty);
      }
      return names.map((name) => folder + "/" + name);
    };
    writeFileSync(join(archive, "export_manifest.json"), JSON.stringify({ logical_files: {
      "conversations.json": { files: files("chatgpt") }, "codex.json": { files: files("codex") }, ...extra,
    } }));
  }
  function buildArchive(args: string[] = [], path = process.env.PATH) {
    return spawnSync(process.execPath, ["src/build/main.ts", ...args], {
      cwd: directory, env: { ...process.env, PATH: path }, encoding: "utf8", timeout: 110_000,
    });
  }

  return {
    directory, archive, chatgpt, codex, output, cache, work, attachment, writeChat, buildArchive,
    configure(search: SearchConfig, basePath = "/") {
      return writeFile(join(directory, "site.config.ts"), config +
        `\nObject.assign(search, ${JSON.stringify(search)});\nsite.basePath = ${JSON.stringify(basePath)};\n`);
    },
    build(args: string[] = [], path = process.env.PATH) {
      writeManifest();
      return buildArchive(args, path);
    },
    startBuild(args: string[] = []) {
      writeManifest();
      return spawn(process.execPath, ["src/build/main.ts", ...args], {
        cwd: directory, stdio: ["ignore", "pipe", "pipe"],
      });
    },
  };
}
