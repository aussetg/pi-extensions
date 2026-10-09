// Atomic file replacement with renameat2(RENAME_EXCHANGE).
//
// The new content is written to a sibling, then exchanged with the target in
// one syscall. Afterwards the sibling holds the replaced inode: it is the
// backup, and swapping again is the rollback. Comparing that inode with the one
// that was read turns every replacement into a compare-and-swap, so a write by
// another process (another Pi, an editor) between read and commit is detected
// instead of silently overwritten.
//
// Linux >= 3.15 (btrfs, ext4, xfs, tmpfs) through Pi's embedded Bun. Outside
// Bun this fails loudly; there is no rename(2) fallback. Tests that commit run
// under `BUN_BE_BUN=1 pi test`.
import { lstatSync, type BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import { constants } from "node:os";
import path from "node:path";

const AT_FDCWD = -100;
const RENAME_EXCHANGE = 2;

/**
 * What a file was when it was read. A rename keeps all four fields; a write
 * changes mtime or size. Not ctime: the exchange itself updates it.
 */
export interface FileIdentity { dev: bigint; ino: bigint; mtimeNs: bigint; size: bigint }

export function identityOf(stats: BigIntStats): FileIdentity {
  return { dev: stats.dev, ino: stats.ino, mtimeNs: stats.mtimeNs, size: stats.size };
}

function sameIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.size === b.size;
}

export type Exchange = (a: string, b: string) => void;
let exchange: Exchange | undefined;

/** renameat2(a, b, RENAME_EXCHANGE) from libc. Both paths must exist; the call is its own inverse. */
export async function loadExchange(): Promise<Exchange> {
  if (exchange) return exchange;
  if (!(process.versions as Record<string, string | undefined>).bun) {
    throw new Error("Atomic replacement needs Pi's embedded Bun (bun:ffi renameat2); run tests with BUN_BE_BUN=1 pi test.");
  }
  const { dlopen, FFIType, read } = await import("bun:ffi");
  const libc = dlopen("libc.so.6", {
    renameat2: { args: [FFIType.i32, FFIType.cstring, FFIType.i32, FFIType.cstring, FFIType.u32], returns: FFIType.i32 },
    __errno_location: { args: [], returns: FFIType.ptr },
  });
  const names = new Map(Object.entries(constants.errno).map(([name, value]) => [value, name]));
  const cstring = (value: string) => Buffer.from(`${value}\0`);
  return exchange = (a, b) => {
    if (libc.symbols.renameat2(AT_FDCWD, cstring(a), AT_FDCWD, cstring(b), RENAME_EXCHANGE) === 0) return;
    const errno = read.i32(libc.symbols.__errno_location(), 0);
    const code = names.get(errno) ?? `errno ${errno}`;
    throw Object.assign(new Error(`${code}: cannot exchange '${a}' and '${b}'`), { code, errno });
  };
}

export class ConcurrentChangeError extends Error {
  constructor(name: string) {
    super(`${name} changed after it was read (by another process, or by an earlier operation through another path)`);
  }
}

export class ReplaceError extends Error {
  /** Some target briefly held new content before being swapped back. */
  readonly touched: boolean;
  /** Rollback failures, each naming where the displaced content was kept. */
  readonly stranded: string[];
  /** The file that failed, when one did. */
  readonly index?: number;

  constructor(message: string, touched: boolean, stranded: string[] = [], index?: number) {
    super(message);
    this.touched = touched;
    this.stranded = stranded;
    this.index = index;
  }
}

/**
 * Swap `temp` into `target`; `temp` then holds the replaced inode. If that
 * inode is not `seen`, swap back and throw ConcurrentChangeError. Without
 * `seen` (content planned earlier in the same commit) it is a plain exchange.
 * Throws with the target unchanged, except a ReplaceError with `stranded` set.
 */
export function swapIn(swap: Exchange, temp: string, target: string, seen?: FileIdentity, name = target): void {
  swap(temp, target);
  if (!seen) return;
  let replaced: FileIdentity | undefined;
  try { replaced = identityOf(lstatSync(temp, { bigint: true })); } catch {}
  if (replaced && sameIdentity(replaced, seen)) return;
  try { swap(temp, target); }
  catch (error) {
    throw new ReplaceError(`${name} changed after it was read, and swapping back failed: ${(error as Error).message}`,
      true, [`${name}: the other writer's content is at ${temp}`]);
  }
  throw new ConcurrentChangeError(name);
}

let counter = 0;

export function siblingTempPath(target: string, tag: string): string {
  return path.join(path.dirname(target),
    `.${path.basename(target)}.pi-${process.pid}-${++counter}-${Math.random().toString(16).slice(2, 10)}.${tag}`);
}

export async function writeSiblingTemp(target: string, content: string, mode?: number): Promise<string> {
  const temp = siblingTempPath(target, "tmp");
  try {
    await fs.writeFile(temp, content, { encoding: "utf8", flag: "wx" });
    if (mode !== undefined) await fs.chmod(temp, mode & 0o7777);
    return temp;
  } catch (error) {
    await fs.unlink(temp).catch(() => {});
    throw error;
  }
}

export interface Replacement {
  path: string;
  content: string;
  mode?: number;
  seen: FileIdentity;
  /** Display name for messages. */
  name?: string;
}

/**
 * Replace several files all-or-nothing. Every new file is written before any
 * target changes; then each is swapped in and checked. A failure swaps the
 * earlier ones back. Throws only ReplaceError. Returns cleanup warnings.
 */
export async function replaceFiles(files: readonly Replacement[], signal?: AbortSignal): Promise<string[]> {
  const temps: string[] = [];
  const keep = new Set<string>();
  const cleanup = async () => (await Promise.all(temps.filter((temp) => !keep.has(temp)).map((temp) =>
    fs.unlink(temp).then(() => "", (error: Error) => `Warning: could not remove ${temp}: ${error.message}`))))
    .filter(Boolean);
  try {
    const swap = await loadExchange();
    for (const file of files) {
      try { temps.push(await writeSiblingTemp(file.path, file.content, file.mode)); }
      catch (error) { throw new ReplaceError((error as Error).message, false, [], temps.length); }
    }
    if (signal?.aborted) throw new ReplaceError("Aborted before commit", false);
    // From here on: microseconds, no cancellation points.
    for (let i = 0; i < files.length; i++) {
      const file = files[i]!;
      try {
        swapIn(swap, temps[i]!, file.path, file.seen, file.name);
      } catch (error) {
        const stranded = error instanceof ReplaceError ? [...error.stranded] : [];
        if (stranded.length) keep.add(temps[i]!);
        for (let j = i - 1; j >= 0; j--) {
          try { swap(temps[j]!, files[j]!.path); }
          catch (undo) {
            keep.add(temps[j]!);
            stranded.push(`${files[j]!.name ?? files[j]!.path}: swap back failed (${(undo as Error).message}); original kept at ${temps[j]}`);
          }
        }
        const touched = i > 0 || error instanceof ConcurrentChangeError || stranded.length > 0;
        throw new ReplaceError((error as Error).message, touched, stranded, i);
      }
    }
  } catch (error) {
    await cleanup();
    throw error instanceof ReplaceError ? error : new ReplaceError((error as Error).message, false);
  }
  return cleanup();
}
