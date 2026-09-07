import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Socket } from "node:net";

export interface PeerProbe {
  /** Capture credentials/start time at accept, before asynchronous admission. */
  capture(socket: Socket): { cwd(): Promise<string> };
  close(): void;
}

function startTime(pid: number): string {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const value = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  if (!value || !/^[0-9]+$/.test(value)) throw new Error("Cannot observe peer process start time.");
  return value;
}

async function processContext(pid: number): Promise<string> {
  const base = `/proc/${pid}`;
  const status = await fs.readFile(`${base}/status`, "utf8");
  const fields = ["Uid", "Gid", "Groups", "CapEff", "NoNewPrivs", "Seccomp", "Seccomp_filters"];
  const security = fields.map((key) => {
    const value = status.match(new RegExp(`^${key}:\\s*(.*)$`, "m"))?.[1]?.trim();
    if (value === undefined) throw new Error(`Cannot observe peer ${key}`);
    return value;
  });
  const namespaces = await Promise.all(["user", "mnt", "pid"].map((name) => fs.readlink(`${base}/ns/${name}`)));
  const root = await fs.stat(`${base}/root`);
  return JSON.stringify([security, namespaces, root.dev, root.ino]);
}

export async function loadPeerProbe(directory: string): Promise<PeerProbe> {
  if (process.platform !== "linux" || !(process.versions as Record<string, string>).bun) {
    throw new Error("Patch bridge requires local Linux Pi with embedded Bun.");
  }
  const library = path.join(directory, "peer.so");
  await promisify(execFile)("/usr/bin/cc", [
    "-shared", "-fPIC", "-O2", "-Wall", "-Wextra", "-Werror",
    fileURLToPath(new URL("./peer.c", import.meta.url)), "-o", library,
  ], { timeout: 10_000, maxBuffer: 32_768 });
  const { dlopen, FFIType, ptr } = await import("bun:ffi");
  const native = dlopen(library, {
    patch_bridge_peer: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  });
  let baseline: string;
  try { baseline = await processContext(process.pid); }
  catch (error) { native.close(); throw error; }
  return {
    capture(socket) {
      // Private Bun API, guarded at runtime and by the installed-Pi test.
      const fd = (socket as unknown as { _handle?: { fd?: number } })._handle?.fd;
      if (!Number.isInteger(fd) || fd! < 0) throw new Error("Bun socket descriptor unavailable; patch bridge disabled for this client.");
      const pid = new Int32Array(1), uid = new Uint32Array(1), gid = new Uint32Array(1);
      if (native.symbols.patch_bridge_peer(fd, ptr(pid), ptr(uid), ptr(gid)) !== 0 ||
          uid[0] !== process.getuid!() || gid[0] !== process.getgid!()) {
        throw new Error("Patch bridge peer credentials unavailable or mismatched.");
      }
      const peerPid = pid[0];
      const birth = startTime(peerPid);
      return {
        async cwd() {
          if (startTime(peerPid) !== birth || await processContext(peerPid) !== baseline) {
            throw new Error("Patch bridge execution context mismatch.");
          }
          const cwd = await fs.readlink(`/proc/${peerPid}/cwd`);
          if (!path.isAbsolute(cwd) || cwd.endsWith(" (deleted)") || startTime(peerPid) !== birth) {
            throw new Error("Patch bridge peer cwd unavailable or changed identity.");
          }
          return cwd;
        },
      };
    },
    close: () => native.close(),
  };
}
