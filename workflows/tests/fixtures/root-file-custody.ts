import fs from "node:fs";
import { vi } from "vitest";

/**
 * Unprivileged unit-test adapter, not a permissions test. It models the
 * root-owned evidence metadata while preserving real file reads, writes,
 * links, synchronization and SQLite operations in an isolated fixture.
 */
export function modelRootFileCustody(snapshotDirectory: string): void {
  const root = "/run/pi-workflow-terminal-cleanup";
  const translate = (value: fs.PathLike) =>
    String(value) === root ? snapshotDirectory : value;
  const originalMkdir = fs.promises.mkdir.bind(fs.promises);
  vi.spyOn(fs.promises, "mkdir").mockImplementation(
    (async (target: fs.PathLike, options: unknown) =>
      originalMkdir(translate(target), options as fs.MakeDirectoryOptions)) as typeof fs.promises.mkdir,
  );
  const originalMkdtemp = fs.promises.mkdtemp.bind(fs.promises);
  vi.spyOn(fs.promises, "mkdtemp").mockImplementation(
    (async (prefix: string) => originalMkdtemp(prefix.replace(root, snapshotDirectory))) as typeof fs.promises.mkdtemp,
  );
  const originalLstat = fs.promises.lstat.bind(fs.promises);
  vi.spyOn(fs.promises, "lstat").mockImplementation(
    (async (target: fs.PathLike) => {
      const status = await originalLstat(translate(target));
      status.uid = 0; status.gid = 0;
      return status;
    }) as typeof fs.promises.lstat,
  );
  const originalOpen = fs.promises.open.bind(fs.promises);
  vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
    const handle = await originalOpen(...args);
    const originalStat = handle.stat.bind(handle);
    vi.spyOn(handle, "stat").mockImplementation(
      (async (...args: Parameters<typeof originalStat>) => {
        const status = await originalStat(...args);
        status.uid = typeof status.uid === "bigint" ? 0n : 0;
        status.gid = typeof status.gid === "bigint" ? 0n : 0;
        return status;
      }) as typeof handle.stat,
    );
    return handle;
  });
  vi.spyOn(process, "geteuid").mockReturnValue(0);
}
