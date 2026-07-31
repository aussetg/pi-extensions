import fs from "node:fs";
import path from "node:path";
import {
  DefaultPackageManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "../persistence/paths.js";

export interface VerificationPackageRoot {
  namespace: "user" | "project";
  path: string;
}

/**
 * Resolve package roots through Pi's own settings/package manager. Missing
 * packages are skipped because ordinary resource loading already owns installs.
 */
export async function discoverVerificationPackageRoots(
  cwd: string,
  options: {
    includeProject: boolean;
    agentDir?: string;
  },
): Promise<VerificationPackageRoot[]> {
  const agentDir = path.resolve(options.agentDir ?? getAgentDir());
  const settings = SettingsManager.create(path.resolve(cwd), agentDir, {
    projectTrusted: options.includeProject,
  });
  const packages = new DefaultPackageManager({
    cwd: path.resolve(cwd),
    agentDir,
    settingsManager: settings,
  });
  const roots = new Map<string, VerificationPackageRoot>();
  const add = async (
    namespace: "user" | "project",
    candidate: string | undefined,
  ): Promise<void> => {
    if (!candidate || (namespace === "project" && !options.includeProject)) return;
    let real: string;
    try {
      real = await fs.promises.realpath(candidate);
      if (!(await fs.promises.lstat(real)).isDirectory()) return;
    } catch {
      return;
    }
    const key = `${namespace}\u0000${real}`;
    roots.set(key, { namespace, path: real });
  };

  for (const configured of packages.listConfiguredPackages()) {
    await add(configured.scope, configured.installedPath);
  }

  const resolved = await packages.resolve(async () => "skip");
  for (const resource of resolved.extensions) {
    if (!resource.enabled || resource.metadata.scope === "temporary") continue;
    const namespace = resource.metadata.scope;
    if (resource.metadata.origin === "package") {
      await add(namespace, resource.metadata.baseDir);
      continue;
    }
    await add(
      namespace,
      await nearestPackageRoot(resource.path, resource.metadata.baseDir),
    );
  }
  for (const resource of [
    ...resolved.skills,
    ...resolved.prompts,
    ...resolved.themes,
  ]) {
    if (!resource.enabled
      || resource.metadata.scope === "temporary"
      || resource.metadata.origin !== "package") {
      continue;
    }
    await add(resource.metadata.scope, resource.metadata.baseDir);
  }

  return [...roots.values()].sort((left, right) =>
    left.namespace.localeCompare(right.namespace)
    || left.path.localeCompare(right.path));
}

async function nearestPackageRoot(
  resourcePath: string,
  boundary?: string,
): Promise<string | undefined> {
  const limit = boundary ? path.resolve(boundary) : undefined;
  let current = path.dirname(path.resolve(resourcePath));
  while (true) {
    try {
      const stat = await fs.promises.lstat(path.join(current, "package.json"));
      if (stat.isFile() && !stat.isSymbolicLink()) return current;
    } catch (error: any) {
      if (error?.code !== "ENOENT") return undefined;
    }
    if (current === limit) return undefined;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    if (limit) {
      const relative = path.relative(limit, parent);
      if (relative === ".."
        || relative.startsWith(`..${path.sep}`)
        || path.isAbsolute(relative)) {
        return undefined;
      }
    }
    current = parent;
  }
}
