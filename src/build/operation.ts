import { spawnSync } from "node:child_process";
import { lstat, mkdir, open, readdir, rename, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../../", import.meta.url));
export const cache = join(root, ".cache");
export const output = join(root, "dist");
const lockPath = join(cache, "build.lock");
const busy = "A build or clean is already in progress. Deployments also hold the build lock.";
const conflictExit = 100;

class OperationError extends Error {}

async function acquireLock(signal: AbortSignal, removeCacheOnRelease: boolean) {
  if (process.platform === "linux") {
    const directory = await open(root, "r");
    try {
      // Only flock inherits the descriptor. Node retains the same open file description.
      const result = spawnSync("flock", ["-x", "-n", "-E", String(conflictExit), "3"], {
        stdio: ["ignore", "ignore", "pipe", directory.fd], encoding: "utf8",
      });
      if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        throw new OperationError("Build, clean, and deploy require flock on PATH on Linux.");
      }
      if (result.error) throw result.error;
      if (result.status === conflictExit) throw new OperationError(busy);
      if (result.status !== 0) {
        throw new OperationError("Could not lock the project directory with flock. " +
          (result.stderr.trim() || result.signal || `Exit code ${result.status}.`));
      }
      return () => directory.close();
    } catch (error) {
      await directory.close();
      throw error;
    }
  }

  for (;;) {
    signal.throwIfAborted();
    await mkdir(cache, { recursive: true, mode: 0o700 });
    try {
      const lock = await open(lockPath, "wx");
      return async () => {
        await lock.close();
        await rm(lockPath, { force: true });
        if (removeCacheOnRelease) {
          try {
            await rmdir(cache);
          } catch (error) {
            if (!["ENOENT", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
          }
        }
      };
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "EEXIST") throw new OperationError(`${busy} Check .cache/build.lock if an earlier run was forcibly terminated.`);
      // Clean can remove an empty cache directory before this process opens its lock file.
      if (code !== "ENOENT") throw error;
    }
  }
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function recoverBuilds(signal: AbortSignal) {
  const abandoned = (await readdir(cache, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("build-"))
    .map(({ name }) => join(cache, name));
  if (!await statIfPresent(output)) {
    const backups: string[] = [];
    for (const path of abandoned) {
      signal.throwIfAborted();
      const previous = join(path, "previous");
      if ((await statIfPresent(previous))?.isDirectory()) backups.push(previous);
    }
    if (backups.length > 1) {
      throw new OperationError(`Cannot restore dist/ because multiple previous builds are available:\n${backups.join("\n")}`);
    }
    if (backups.length === 1) await rename(backups[0], output);
  }
  for (const path of abandoned) {
    signal.throwIfAborted();
    await rm(path, { recursive: true, force: true });
  }
}

export async function runBuildOperation(name: "Build" | "Clean" | "Deploy", run: (signal: AbortSignal) => Promise<void>) {
  const abort = new AbortController();
  const { signal } = abort;
  let interruption: "SIGINT" | "SIGTERM" | undefined;
  const interrupt = (received: "SIGINT" | "SIGTERM") => {
    interruption ??= received;
    abort.abort(new Error(`${name} interrupted by ${received}.`));
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const release = await acquireLock(signal, name === "Clean");
    try {
      signal.throwIfAborted();
      await mkdir(cache, { recursive: true, mode: 0o700 });
      await recoverBuilds(signal);
      signal.throwIfAborted();
      await run(signal);
    } finally {
      await release();
    }
  } catch (error) {
    if (!signal.aborted || error !== signal.reason) {
      process.exitCode = 1;
      if (error instanceof Error && (error instanceof OperationError || interruption || name === "Deploy")) console.error(error.message);
      else console.error(error);
    }
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    if (interruption) {
      console.error(`${name} interrupted by ${interruption}.`);
      process.exitCode = interruption === "SIGINT" ? 130 : 143;
    }
  }
}
