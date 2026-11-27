import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";

import { findPackages, restoreDependencies } from "./dependencies.ts";
import { checkoutRepository, type Repository } from "./github.ts";
import type { ThreadPaths } from "./store.ts";


export async function prepareRepository(
  repository: Repository,
  baseBranch: string,
  paths: ThreadPaths,
  directory: string,
) {
  const staged = join(paths.staging, directory);
  const target = join(paths.workspace, directory);
  await rm(staged, { recursive: true, force: true });
  await mkdir(paths.staging, { recursive: true });
  try {
    const head = await checkoutRepository(repository, baseBranch, staged);
    const packages = await findPackages(staged);
    const restored = await restoreDependencies(repository.fullName, staged, packages);
    await rename(staged, target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST" || error.code === "ENOTEMPTY" || error.code === "ENOTDIR") {
        throw new Error(`${directory} already exists in the working directory. Move or delete it, then try again.`);
      }
      throw error;
    });
    return { head, packages, restored };
  } catch (error) {
    await rm(staged, { recursive: true, force: true });
    throw error;
  }
}
