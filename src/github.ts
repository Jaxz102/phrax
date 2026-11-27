import { execFile } from "node:child_process";
import { copyFile, mkdir, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { config } from "./config.ts";
import { sharedPaths, withLock } from "./store.ts";

const execFileAsync = promisify(execFile);
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const gitTimeoutMs = 5 * 60_000;

export interface Repository {
  owner: string;
  repo: string;
  fullName: string;
}

/** Normalizes a configured name (e.g. "Mobile App" -> "mobile-app"). */
function normalizeName(value: string) {
  return value.trim().toLowerCase().replace(/[\s_]+/gu, "-");
}

/** Strips a github.com URL prefix, trailing slash, and .git suffix. */
export function normalizeFullName(value: string) {
  return value.trim().replace(/^https:\/\/github\.com\//u, "").replace(/\/$/u, "").replace(/\.git$/u, "");
}

/**
 * Resolves a configured name such as "backend", or an owner/repository
 * string. With no value, falls back to PHRAX_DEFAULT_REPOSITORY.
 */
export function resolveRepository(value?: string): Repository {
  const requested = value?.trim();
  const named = requested ? config.repositories[normalizeName(requested)] : undefined;
  const configured = named ?? (requested || config.defaultRepository);
  if (!configured) {
    throw new Error("No repository was provided and PHRAX_DEFAULT_REPOSITORY is not set. Ask the user which repository to use.");
  }
  const normalized = normalizeFullName(configured);
  if (!repositoryPattern.test(normalized)) {
    const names = Object.keys(config.repositories);
    throw new Error(
      `Invalid repository ${JSON.stringify(configured)}. Expected owner/repository` +
        (names.length ? ` or one of: ${names.join(", ")}.` : "."),
    );
  }
  const [owner, repo] = normalized.split("/") as [string, string];
  if ([owner, repo].some((part) => /^\.+$/u.test(part))) {
    throw new Error(`Invalid repository ${JSON.stringify(configured)}.`);
  }
  return { owner, repo, fullName: `${owner}/${repo}` };
}

function remoteUrl(repository: Repository) {
  return `https://github.com/${repository.fullName}.git`;
}

/**
 * Runs Git on the host. The token is passed through GIT_CONFIG_* environment
 * variables, so it is never written to a repository config or shown in argv.
 * Global and system Git config are ignored so host settings cannot interfere.
 */
export async function git(args: string[], options: { cwd?: string; authenticated?: boolean } = {}) {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  if (options.authenticated) {
    const basic = Buffer.from(`x-access-token:${config.githubToken}`).toString("base64");
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraheader";
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basic}`;
  }
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd: options.cwd,
      env,
      maxBuffer: 16 * 1024 * 1024,
      timeout: gitTimeoutMs,
    });
    return stdout.trim();
  } catch (error) {
    const failure = error as { stderr?: string; message: string; killed?: boolean };
    if (failure.killed) throw new Error(`git ${args[0]} timed out after ${gitTimeoutMs / 60_000} minutes.`);
    const details = (failure.stderr || failure.message).trim().slice(0, 2_000);
    throw new Error(`git ${args[0]} failed: ${details}`);
  }
}

async function githubRequest<T>(method: "GET", path: string): Promise<T> {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${config.githubToken}`,
      "User-Agent": "Phrax",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!response.ok) {
    const details = (await response.text()).slice(0, 2_000);
    throw new Error(`GitHub ${method} ${path} failed with ${response.status}: ${details}`);
  }
  return (await response.json()) as T;
}

function repoPath(repository: Repository) {
  return `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}`;
}

export async function getDefaultBranch(repository: Repository) {
  const metadata = await githubRequest<{ default_branch: string }>("GET", repoPath(repository));
  return metadata.default_branch;
}

export function mirrorPath(fullName: string) {
  const [owner, repo] = fullName.toLowerCase().split("/") as [string, string];
  return join(sharedPaths.mirrors, owner, `${repo}.git`);
}

/**
 * Fetches the branch tip (depth 1) into the repository's shared bare mirror,
 * then checks it out at destination, which must not exist yet. The checkout
 * borrows the mirror's objects through objects/info/alternates instead of
 * copying them; `git clone --shared` can't do this from a shallow source.
 * The sandbox can read the mirror but not write it, so host Git only ever
 * runs in directories the agent cannot have touched.
 */
export async function checkoutRepository(repository: Repository, branch: string, destination: string) {
  const ref = `refs/heads/${branch}`;
  await git(["check-ref-format", ref]).catch(() => {
    throw new Error(`Invalid branch name ${JSON.stringify(branch)}.`);
  });
  const mirror = mirrorPath(repository.fullName);
  return withLock(mirror, async () => {
    await mkdir(dirname(mirror), { recursive: true });
    await git(["init", "--quiet", "--bare", mirror]);
    // Thread clones depend on these objects, so gc must never prune them.
    await git(["config", "gc.pruneExpire", "never"], { cwd: mirror });
    await git(["fetch", "--quiet", "--depth=1", "--no-tags", remoteUrl(repository), `+${ref}:${ref}`], {
      cwd: mirror,
      authenticated: true,
    });
    const head = await git(["rev-parse", "--verify", `${ref}^{commit}`], { cwd: mirror });
    const now = new Date();
    await utimes(mirror, now, now);

    await git(["init", "--quiet", "--template=", `--initial-branch=${branch}`, destination]);
    const dotGit = join(destination, ".git");
    await mkdir(join(dotGit, "objects", "info"), { recursive: true });
    await writeFile(join(dotGit, "objects", "info", "alternates"), `${join(mirror, "objects")}\n`);
    await copyFile(join(mirror, "shallow"), join(dotGit, "shallow")).catch((error: NodeJS.ErrnoException) => {
      // A repository whose only commit is its root has no shallow boundary.
      if (error.code !== "ENOENT") throw error;
    });
    const local = { cwd: destination };
    await git(["remote", "add", "origin", remoteUrl(repository)], local);
    await git(["update-ref", `refs/remotes/origin/${branch}`, head], local);
    await git(["update-ref", ref, head], local);
    await git(["config", `branch.${branch}.remote`, "origin"], local);
    await git(["config", `branch.${branch}.merge`, ref], local);
    await git(["config", "user.name", "Phrax"], local);
    await git(["config", "user.email", "phrax[bot]@users.noreply.github.com"], local);
    await git(["reset", "--quiet", "--hard", head], local);
    return head;
  });
}
