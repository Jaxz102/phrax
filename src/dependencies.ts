import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, rm, utimes } from "node:fs/promises";
import { join, posix, sep } from "node:path";
import { promisify } from "node:util";

import { git } from "./github.ts";
import { sharedPaths, withLock } from "./store.ts";

const execFileAsync = promisify(execFile);

const lockfiles = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"];
/** Files npm, pnpm, and Yarn write into node_modules once an install has finished. */
const installMarkers = [".package-lock.json", ".modules.yaml", ".yarn-integrity", ".yarn-state.yml"];
/** Build tool caches that end up in node_modules but are not part of the install. */
const disposable = [".cache", ".vite"];

/** Directories of a fresh, host-only checkout that hold a tracked lockfile. */
export async function findPackages(checkout: string) {
  const output = await git(["ls-files", "-z", "--", ...lockfiles.map((name) => `:(glob)**/${name}`)], {
    cwd: checkout,
  });
  const directories = output
    .split("\0")
    .filter((path) => path && !path.split("/").includes("node_modules"))
    .map((path) => posix.dirname(path));
  return [...new Set(directories)].sort();
}

let nodeVersion: Promise<string> | undefined;

/** The Node version the agent's commands run, which native modules are built against. */
function agentNodeVersion() {
  nodeVersion ??= execFileAsync("node", ["--version"], { env: { PATH: process.env.PATH } }).then(
    ({ stdout }) => stdout.trim(),
    () => "unknown",
  );
  return nodeVersion;
}

async function isRegularFile(path: string) {
  return (await lstat(path).catch(() => undefined))?.isFile() ?? false;
}

/**
 * Hashes everything an install's result depends on. Only regular files are
 * read: the agent may have replaced a lockfile with a symlink or a FIFO.
 */
async function snapshotKey(fullName: string, relative: string, packageDir: string) {
  const hash = createHash("sha256").update(
    JSON.stringify([fullName.toLowerCase(), relative, await agentNodeVersion(), process.platform, process.arch]),
  );
  let hasLockfile = false;
  for (const name of ["package.json", ...lockfiles]) {
    const path = join(packageDir, name);
    hash.update(`\0${name}\0`);
    if (!(await isRegularFile(path))) continue;
    hash.update(await readFile(path));
    if (name !== "package.json") hasLockfile = true;
  }
  return hasLockfile ? hash.digest("hex") : undefined;
}

/** Copy-on-write copy where the filesystem supports it (APFS, Btrfs, XFS); a plain copy otherwise. */
async function copyTree(source: string, destination: string) {
  const cow = process.platform === "darwin" ? ["-c", "-R", "-P"] : ["-a", "--reflink=auto"];
  try {
    await execFileAsync("cp", [...cow, source, destination]);
  } catch {
    await rm(destination, { recursive: true, force: true });
    await execFileAsync("cp", ["-R", "-P", source, destination]);
  }
}

async function touch(path: string) {
  const now = new Date();
  await utimes(path, now, now);
}

/**
 * Copies matching node_modules snapshots into a fresh checkout that the agent
 * has not seen yet. Returns the package directories that were restored.
 */
export async function restoreDependencies(fullName: string, checkout: string, packages: string[]) {
  const restored: string[] = [];
  for (const relative of packages) {
    const packageDir = join(checkout, relative);
    const key = await snapshotKey(fullName, relative, packageDir);
    if (!key) continue;
    const snapshot = join(sharedPaths.snapshots, key);
    const done = await withLock(snapshot, async () => {
      if (!(await lstat(snapshot).catch(() => undefined))) return false;
      if (await lstat(join(packageDir, "node_modules")).catch(() => undefined)) return false;
      await copyTree(join(snapshot, "node_modules"), join(packageDir, "node_modules"));
      await touch(snapshot);
      return true;
    });
    if (done) restored.push(relative);
  }
  return restored;
}

/**
 * Snapshots each package's node_modules once an install has completed in the
 * agent's checkout, unless a snapshot for the same lockfile hash exists.
 * Called after every Bash command, so it returns quickly when there is
 * nothing to do.
 */
export async function snapshotDependencies(fullName: string, checkout: string, packages: string[], workspace: string) {
  const workspaceReal = await realpath(workspace);
  for (const relative of packages) {
    const packageDir = join(checkout, relative);
    const nodeModules = join(packageDir, "node_modules");
    const info = await lstat(nodeModules).catch(() => undefined);
    if (!info?.isDirectory()) continue;
    // Refuse a node_modules reached through a symlink out of the workspace,
    // which would copy host files into a snapshot other threads restore.
    const real = await realpath(nodeModules).catch(() => undefined);
    if (!real?.startsWith(workspaceReal + sep)) continue;
    const markers = await Promise.all(installMarkers.map((name) => isRegularFile(join(real, name))));
    if (!markers.some(Boolean)) continue;

    const key = await snapshotKey(fullName, relative, packageDir);
    if (!key) continue;
    const snapshot = join(sharedPaths.snapshots, key);
    await withLock(snapshot, async () => {
      if (await lstat(snapshot).catch(() => undefined)) return;
      const partial = `${snapshot}.partial-${randomUUID()}`;
      await mkdir(partial, { recursive: true });
      try {
        await copyTree(real, join(partial, "node_modules"));
        await Promise.all(
          disposable.map((name) => rm(join(partial, "node_modules", name), { recursive: true, force: true })),
        );
        await rename(partial, snapshot);
      } catch (error) {
        await rm(partial, { recursive: true, force: true });
        throw error;
      }
    });
  }
}
