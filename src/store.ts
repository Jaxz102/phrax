import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { config } from "./config.ts";

/** Everything Phrax remembers about one Slack thread. */
export interface ThreadState {
  channel: string;
  threadTs: string;
  sessionId?: string;
  /** Epoch milliseconds of the last turn; threads idle since before today are swept. */
  lastActive?: number;
  repositories?: Record<string, ClonedRepository>;
}

export interface ClonedRepository {
  /** Subdirectory of the workspace that holds the clone. */
  directory: string;
  baseBranch: string;
  /** Directories (relative to the clone, "." for its root) that have a JavaScript lockfile. */
  packages?: string[];
}

export interface ThreadPaths {
  root: string;
  /** The agent's working directory; each repository is cloned into a subdirectory. */
  workspace: string;
  /** Host-only directory where clones are prepared before moving into the workspace. */
  staging: string;
  tmp: string;
  /** CLAUDE_CONFIG_DIR for this thread, so its session transcripts are deleted with it. */
  claudeConfig: string;
}

/** Data shared by every thread. */
export const sharedPaths = {
  threads: join(config.dataDir, "threads"),
  /** Package manager caches (npm, pip, Go, ...). */
  cache: join(config.dataDir, "cache"),
  /** One shallow bare repository per GitHub repository; thread clones borrow its objects. */
  mirrors: join(config.dataDir, "mirrors"),
  /** node_modules snapshots keyed by lockfile hash, restored with copy-on-write. */
  snapshots: join(config.dataDir, "snapshots"),
};

const statePath = join(config.dataDir, "state.json");
const threads = new Map<string, ThreadState>();
let writeChain = Promise.resolve();

export function threadKey(teamId: string, channel: string, threadTs: string) {
  return `${teamId}:${channel}:${threadTs}`;
}

export function threadId(key: string) {
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
}

export function threadPaths(key: string): ThreadPaths {
  const root = join(sharedPaths.threads, threadId(key));
  return {
    root,
    workspace: join(root, "workspace"),
    staging: join(root, "staging"),
    tmp: join(root, "tmp"),
    claudeConfig: join(root, "claude"),
  };
}

export async function loadThreads() {
  try {
    const saved = JSON.parse(await readFile(statePath, "utf8")) as Record<string, ThreadState>;
    for (const [key, state] of Object.entries(saved)) threads.set(key, state);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function getThread(key: string) {
  return threads.get(key);
}

export function listThreads() {
  return [...threads.entries()];
}

export function saveThread(key: string, state: ThreadState) {
  threads.set(key, state);
  return persist();
}

/** Forgets a thread and deletes its workspace, scratch space, and session transcripts. */
export async function deleteThread(key: string) {
  threads.delete(key);
  await rm(threadPaths(key).root, { recursive: true, force: true });
  await persist();
}

function persist() {
  const snapshot = JSON.stringify(Object.fromEntries(threads), null, 2);
  writeChain = writeChain.then(async () => {
    await mkdir(config.dataDir, { recursive: true });
    const temporary = `${statePath}.${process.pid}.tmp`;
    await writeFile(temporary, `${snapshot}\n`, "utf8");
    await rename(temporary, statePath);
  });
  return writeChain;
}

const lockTails = new Map<string, Promise<unknown>>();

/** Runs tasks with the same key one at a time, in call order. */
export async function withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = lockTails.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(task);
  lockTails.set(key, current);
  try {
    return await current;
  } finally {
    if (lockTails.get(key) === current) lockTails.delete(key);
  }
}
