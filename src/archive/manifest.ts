import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const manifestName = "export_manifest.json";
interface LogicalFile { files: string[] }
type ArchiveInput = "conversations.json" | "library_files.json";

function validPath(name: unknown): name is string {
  return typeof name === "string" && Boolean(name) && !/[\\\0]/.test(name) &&
    !isAbsolute(name) && !name.split("/").some((part) => part === ".." || part === "." || !part);
}

async function ifPresent<T>(operation: Promise<T>) {
  try {
    return await operation;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function openArchives(directory: string, signal: AbortSignal) {
  const entries = await ifPresent(readdir(directory, { withFileTypes: true }));
  const names = entries?.filter((entry) => entry.isDirectory()).map(({ name }) => name).sort().reverse() ?? [];
  if (entries?.some(({ name }) => name === manifestName)) {
    const archive = await openArchive(directory);
    for (const name of names) {
      signal.throwIfAborted();
      const ownsManifest = archive.internalDirectories.get(name);
      if (ownsManifest === undefined || (!ownsManifest && await ifPresent(lstat(join(directory, name, manifestName))))) {
        throw new Error(`Cannot mix a direct archive export with child input directory ${JSON.stringify(name)}.`);
      }
    }
    return { archives: [archive], multiple: false };
  }
  if (!names.length) throw new Error(`No archive exports found in ${directory}. Expected a manifest for ChatGPT conversations.json.`);
  const archives: Archive[] = [];
  for (const name of names) {
    signal.throwIfAborted();
    try {
      archives.push(await openArchive(join(directory, name)));
    } catch (error) {
      throw new Error(`Could not open archive export ${JSON.stringify(name)}.`, { cause: error });
    }
  }
  return { archives, multiple: true };
}

export async function openArchive(directory: string) {
  const root = await realpath(directory);
  async function locate(name: string) {
    if (!validPath(name)) throw new Error("Invalid archive file path.");
    const path = await realpath(resolve(root, name));
    const rel = relative(root, path);
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
      throw new Error("Archive file resolves outside the archive directory.");
    }
    return path;
  }
  async function read(name: string): Promise<unknown> {
    try {
      return JSON.parse(await readFile(await locate(name), "utf8"));
    } catch (error) {
      throw new Error(`Could not read archive JSON ${name}.`, { cause: error });
    }
  }
  const manifest = await read(manifestName) as {
    logical_files?: Record<string, LogicalFile>;
  } | null;
  const logical = manifest?.logical_files;
  if (!logical || typeof logical !== "object" || Array.isArray(logical)) {
    throw new Error("Missing logical_files in export_manifest.json.");
  }
  const files = (name: ArchiveInput): string[] => Object.hasOwn(logical, name) ? logical[name].files : [];
  // A listed child manifest belongs to this export, like any other listed file.
  const internalDirectories = new Map<string, boolean>();
  for (const [key, entry] of Object.entries(logical)) {
    const paths = entry?.files;
    if ((key === "conversations.json" || key === "library_files.json") &&
        (!Array.isArray(paths) || !paths.every(validPath) || new Set(paths).size !== paths.length)) {
      throw new Error(`Invalid manifest entry for ${key}.`);
    }
    for (const path of Array.isArray(paths) ? paths.filter(validPath) : []) {
      const slash = path.indexOf("/");
      if (slash < 0) continue;
      const name = path.slice(0, slash);
      if (!internalDirectories.get(name)) internalDirectories.set(name, path.slice(slash + 1) === manifestName);
    }
  }
  return { read, files, internalDirectories };
}

export type Archive = Awaited<ReturnType<typeof openArchive>>;

export async function readRecords(archive: Archive, file: string): Promise<unknown[]> {
  const records = await archive.read(file);
  if (!Array.isArray(records)) throw new Error(`Expected an array in ${file}.`);
  return records;
}
