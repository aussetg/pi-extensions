import fs from "node:fs";
import { sha256 } from "../utils/hashes.js";
import { HOST_INFERENCE_LIMITS } from "../agents/host-inference-contract.js";
import { InferenceFailure, readInferenceDiagnostic } from "../agents/inference-diagnostic.js";
import { WORKER_UID } from "./identities.js";
import { READ, fd } from "./held.js";

/** Inference mailboxes carry whole host frames. */
export const PRIVATE_MAILBOX_BYTES = HOST_INFERENCE_LIMITS.bytes;
export const privateMailboxPause = () => new Promise(resolve => setTimeout(resolve, 10));
/** With inotify, re-probing only bounds a lost event (queue overflow). */
const RECHECK_MS = 1000;

/** Resolves with the first defined `probe()` result. An inotify watch on
 * `directory` wakes the wait whenever `name` changes there, so an idle wait
 * costs nothing; without inotify it falls back to the 10 ms poll. The wake-up
 * is armed before each probe, so a change during the probe is never lost. */
export async function privateAwait<T>(directory: string, name: string,
  probe: () => Promise<T | undefined>, signal?: AbortSignal): Promise<T> {
  let wake = () => {};
  let watcher: fs.FSWatcher | undefined;
  try {
    watcher = fs.watch(directory, (_event, file) => { if (!file || file === name) wake(); });
    watcher.on("error", () => { watcher?.close(); watcher = undefined; wake(); });
  } catch { watcher = undefined; }
  const abort = () => wake();
  signal?.addEventListener("abort", abort);
  try {
    for (;;) {
      signal?.throwIfAborted();
      const changed = new Promise<void>(resolve => { wake = resolve; });
      const value = await probe();
      if (value !== undefined) return value;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([changed, new Promise(resolve => { timer = setTimeout(resolve, watcher ? RECHECK_MS : 10); })]);
      clearTimeout(timer);
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    watcher?.close();
  }
}

/** Sandbox side: the owner creates /inputs/ready once inputs are complete. */
export const privateInputsReady = () =>
  privateAwait("/inputs", "ready", async () => fs.existsSync("/inputs/ready") || undefined);

/** Startup of every sandboxed entry. Reports `ready`, waits for the native
 * owner's `G` on stdin, reports `inputs`, waits for the owner to finish them,
 * and returns the entry's configuration from /semantic.json. */
export async function privateEntryHandshake<T = any>(role: string): Promise<T> {
  if (process.geteuid?.() !== WORKER_UID) throw new Error(`${role} requires issued identity`);
  const config = JSON.parse(fs.readFileSync("/semantic.json", "utf8"));
  fs.writeSync(1, '{"stage":"ready"}\n');
  const gate = Buffer.alloc(1);
  for (;;) {
    try {
      if (fs.readSync(0, gate, 0, 1, null) !== 1 || gate.toString() !== "G") throw new Error(`${role} gate refused`);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
      await privateMailboxPause();
    }
  }
  fs.writeSync(1, '{"stage":"inputs"}\n');
  await privateInputsReady();
  return config;
}

/** A held directory, fixed numeric names and bounded opaque frames. Scratch
 * mailboxes are not durable receipts or physical authority. Each receiver must
 * independently consume an ordinal once and retain its authoritative record. */
export class PrivateMailbox {
  constructor(readonly directory: fs.promises.FileHandle, private readonly uid: number) {}

  private name(ordinal: number, kind: "request" | "response") {
    if (!Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > 8192) {
      throw new Error("Private mailbox ordinal exceeds its bound");
    }
    return `${fd(this.directory)}/${ordinal}.${kind}`;
  }

  async read(ordinal: number, kind: "request" | "response"): Promise<Buffer | undefined> {
    let file: fs.promises.FileHandle;
    try { file = await fs.promises.open(this.name(ordinal, kind), READ); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(this.uid)
        || before.gid !== BigInt(this.uid) || before.size > BigInt(PRIVATE_MAILBOX_BYTES)) {
        throw new Error("Private mailbox frame lost custody or exceeded its bound");
      }
      const buffer = Buffer.alloc(Number(before.size) + 1);
      let used = 0;
      while (used < buffer.length) {
        const read = await file.read(buffer, used, buffer.length - used, used);
        if (!read.bytesRead) break;
        used += read.bytesRead;
      }
      const after = await file.stat({ bigint: true });
      if (used !== Number(before.size) || after.size !== before.size
        || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
        throw new Error("Private mailbox frame changed during read");
      }
      return buffer.subarray(0, used);
    } finally { await file.close(); }
  }

  /** Waits until another process publishes the frame. */
  async wait(ordinal: number, kind: "request" | "response", signal?: AbortSignal): Promise<Buffer> {
    return await privateAwait(fd(this.directory), `${ordinal}.${kind}`,
      () => this.read(ordinal, kind), signal);
  }

  async put(ordinal: number, kind: "request" | "response", bytes: Buffer): Promise<void> {
    if (bytes.length > PRIVATE_MAILBOX_BYTES) throw new Error("Private mailbox frame exceeds its bound");
    const name = this.name(ordinal, kind);
    try { await fs.promises.lstat(name); throw new Error("Private mailbox frame already exists"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const file = await fs.promises.open(`${name}.pending`, "wx", 0o600);
    try {
      await file.writeFile(bytes);
      if (process.geteuid?.() === 0) await file.chown(this.uid, this.uid);
      await file.sync();
    } finally { await file.close(); }
    await fs.promises.rename(`${name}.pending`, name);
    await this.directory.sync();
  }
}

/** Concurrent coordinator calls use distinct ordinals; SDK protocol callers
 * can serialize on their existing protocol/event queue when required. */
export function privateMailboxClient(mailbox: PrivateMailbox, options: {
  /** Tells the owner that request `ordinal` is waiting. */
  notify?: (ordinal: number) => void;
  /** The reply member that carries the answer. Host inference uses `message`. */
  field?: "result" | "message";
} = {}) {
  const { notify, field = "result" } = options;
  let ordinal = 0;
  return async (value: unknown, signal?: AbortSignal): Promise<unknown> => {
    signal?.throwIfAborted();
    const current = ++ordinal, bytes = Buffer.from(JSON.stringify(value));
    await mailbox.put(current, "request", bytes);
    notify?.(current);
    const reply = JSON.parse((await mailbox.wait(current, "response", signal)).toString());
    if (reply.requestHash !== sha256(bytes)) throw new Error(`Private mailbox response ${current} changed request`);
    if (reply.error) {
      const diagnostic = readInferenceDiagnostic(reply.diagnostic);
      if (diagnostic) throw new InferenceFailure(diagnostic);
      throw new Error(String(reply.error).slice(0, 8192));
    }
    return reply[field];
  };
}
