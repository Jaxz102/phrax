import { readdir, rm, rmdir, stat } from "node:fs/promises";
import { join } from "node:path";

import { mirrorPath } from "./github.ts";
import { deleteThread, getThread, listThreads, sharedPaths, threadId, withLock } from "./store.ts";

/** Runs a task in a thread's queue, after any turn already running there. */
export type RunInThread = (key: string, task: () => Promise<void>) => Promise<void>;

function startOfToday() {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return today.getTime();
}

const isStale = (key: string, cutoff: number) => (getThread(key)?.lastActive ?? 0) < cutoff;

async function entries(directory: string) {
  return readdir(directory).catch(() => [] as string[]);
}

async function lastModified(path: string) {
  return (await stat(path).catch(() => undefined))?.mtimeMs ?? 0;
}

/**
 * Deletes everything not used today (local time): threads with their
 * workspaces and sessions, mirrors no remaining thread borrows objects from,
 * and node_modules snapshots. The package cache is kept.
 */
export async function sweep(runInThread: RunInThread) {
  const cutoff = startOfToday();

  const stale = listThreads().filter(([key]) => isStale(key, cutoff));
  await Promise.all(
    stale.map(([key]) =>
      runInThread(key, async () => {
        if (getThread(key) && isStale(key, cutoff)) await deleteThread(key);
      }),
    ),
  );

  // Directories left by threads that are no longer in state.json. A thread is
  // saved before its directory is created, so a live one is never matched.
  const directories = await entries(sharedPaths.threads);
  const known = new Set(listThreads().map(([key]) => threadId(key)));
  for (const name of directories) {
    if (!known.has(name)) await rm(join(sharedPaths.threads, name), { recursive: true, force: true });
  }

  const borrowed = () =>
    new Set(listThreads().flatMap(([, state]) => Object.keys(state.repositories ?? {}).map(mirrorPath)));
  for (const owner of await entries(sharedPaths.mirrors)) {
    const ownerDir = join(sharedPaths.mirrors, owner);
    for (const name of await entries(ownerDir)) {
      const mirror = join(ownerDir, name);
      await withLock(mirror, async () => {
        if (borrowed().has(mirror) || (await lastModified(mirror)) >= cutoff) return;
        await rm(mirror, { recursive: true, force: true });
      });
    }
    await rmdir(ownerDir).catch(() => undefined);
  }

  for (const name of await entries(sharedPaths.snapshots)) {
    const snapshot = join(sharedPaths.snapshots, name);
    // Partial snapshots lock on the final path, so this also waits for one in progress.
    const lockKey = snapshot.replace(/\.partial-[^/]+$/u, "");
    await withLock(lockKey, async () => {
      if ((await lastModified(snapshot)) >= cutoff) return;
      await rm(snapshot, { recursive: true, force: true });
    });
  }
}

/** Sweeps now, then shortly after every local midnight. */
export async function startDailySweep(runInThread: RunInThread, onError: (error: unknown) => void) {
  const run = () => sweep(runInThread).catch(onError);
  const scheduleNext = () => {
    const next = new Date();
    next.setHours(24, 0, 5, 0);
    setTimeout(() => void run().finally(scheduleNext), next.getTime() - Date.now());
  };
  await run();
  scheduleNext();
}
