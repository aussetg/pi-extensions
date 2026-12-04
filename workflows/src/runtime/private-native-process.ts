import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { Socket } from "node:net";
import { publishTerminalEvidenceRecord } from "./terminal-evidence-files.js";
import { readRootLifecycleRecord } from "./root-directory-custody.js";
import { sha256, stableHash } from "../utils/hashes.js";
import type { SafetyConfiguration } from "./durable-types.js";
import { privateAwait } from "./private-mailbox.js";
import { STORAGE_UID } from "./identities.js";
import { DIR, fd } from "./held.js";
import type { PrivateRunWedge } from "./private-run-publication.js";

const HELPER_MEMORY_BYTES = 256 * 1024 * 1024;
const HELPER_TASKS = 32;

/** Root-selected bounds for one sandboxed process group. */
export interface PrivateProcessLimits {
  wallClockMs: number;
  memoryBytes: number;
  tasks: number;
  cpuQuotaPercent: number;
  cpuWeight: number;
}

/** Agent lanes, control, commands and verifiers get the run's per-group
 * budget. Fixed helper programs (parsers, publishers) keep small ceilings. */
export function privateProcessLimits(
  safety: SafetyConfiguration, wallClockMs: number, kind: "run" | "helper" = "run",
): PrivateProcessLimits {
  return {
    wallClockMs,
    memoryBytes: kind === "helper" ? Math.min(safety.memoryBytes, HELPER_MEMORY_BYTES) : safety.memoryBytes,
    tasks: kind === "helper" ? Math.min(safety.tasks, HELPER_TASKS) : safety.tasks,
    cpuQuotaPercent: safety.cpuQuotaPercent,
    cpuWeight: safety.cpuWeight,
  };
}

/** RLIMIT_CPU is a backstop that cannot fire before the wall-clock deadline:
 * cpu.max already caps how fast any one process can spend CPU time. */
export function privateCpuSeconds(limits: PrivateProcessLimits): number {
  return Math.ceil(limits.wallClockMs / 1000 * Math.max(1, limits.cpuQuotaPercent / 100));
}

/** A group still populated this long after its first kill is wedged. */
export const PRIVATE_WEDGE_AFTER_MS = 30_000;

let wedgeListener: ((wedge: PrivateRunWedge) => Promise<void>) | undefined;
/** One owner process serves one run, so one listener is enough. */
export function onPrivateWedge(listener: typeof wedgeListener) { wedgeListener = listener; }

/** Never replace authoritative absence with a timeout or a sent signal.
 * A stuck kernel task keeps custody and requires external reconciliation.
 * The kernel signals every `populated` change on cgroup.events through
 * inotify, so a wedged group costs one re-kill per second, not a busy loop.
 * Past PRIVATE_WEDGE_AFTER_MS the drain reports its tasks once and keeps
 * waiting: only the unit's stop timeout ends this owner. */
export async function drainPrivateGroup(group: fs.promises.FileHandle) {
  let reported = false, wedged = false, since: number | undefined;
  await privateAwait(fd(group), "cgroup.events", async () => {
    try {
      if (/^populated 0$/mu.test(await fs.promises.readFile(`${fd(group)}/cgroup.events`, "utf8"))) return true;
      await fs.promises.writeFile(`${fd(group)}/cgroup.kill`, "1");
      since ??= Date.now();
      if (!wedged && Date.now() - since >= PRIVATE_WEDGE_AFTER_MS) { wedged = true; await reportWedge(group); }
    } catch (error) {
      if (!reported) { reported = true; process.stderr.write(`Private owner retains custody: ${String(error)}\n`); }
    }
    return undefined;
  });
}

/** Names what holds the group: pid, scheduler state (D is uninterruptible
 * sleep) and the kernel function it sleeps in. */
async function reportWedge(group: fs.promises.FileHandle) {
  const path = await fs.promises.readlink(fd(group));
  const pids = (await fs.promises.readFile(`${fd(group)}/cgroup.procs`, "utf8")).split("\n").filter(Boolean).slice(0, 16);
  const tasks = [];
  for (const pid of pids) {
    try {
      const stat = await fs.promises.readFile(`/proc/${pid}/stat`, "utf8");
      const wchan = await fs.promises.readFile(`/proc/${pid}/wchan`, "utf8").catch(() => "");
      tasks.push({ pid: Number(pid), state: stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3),
        wchan: wchan.replace(/[^\w.]/gu, "").slice(0, 64) });
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  const wedge: PrivateRunWedge = { format: "pi-workflow-private-wedge", observedAt: new Date().toISOString(), group: path.slice(0, 512), tasks };
  process.stderr.write(`Private worker group ${wedge.group} is wedged: ${
    tasks.map(task => `${task.pid} ${task.state} ${task.wchan}`).join(", ") || "no listed task"}\n`);
  try { await wedgeListener?.(wedge); }
  catch (error) { process.stderr.write(`Private wedge was not published: ${String(error)}\n`); }
}

/** The drained group, as `afterDrain` receives it. */
export interface PrivateProcessFence {
  group: fs.promises.FileHandle;
  issuanceHash: string;
  cancelled: boolean;
}

/** Everything one issued process gets. All of it is selected by trusted root code. */
export interface PrivateProcessInput<T> {
  runId: string;
  admissionHash: string;
  program: string;
  entry: string;
  root: fs.promises.FileHandle;
  name: string;
  groups: fs.promises.FileHandle;
  lease: fs.promises.FileHandle;
  identity: fs.promises.FileHandle;
  runtime: fs.promises.FileHandle;
  execution: fs.promises.FileHandle;
  project: fs.promises.FileHandle;
  state: fs.promises.FileHandle;
  evidence: fs.promises.FileHandle;
  inputs: fs.promises.FileHandle;
  capsule: fs.promises.FileHandle;
  mounts: readonly { source: fs.promises.FileHandle; destination: string }[];
  cwdRelative: string;
  configuration: unknown;
  grant: Readonly<Record<string, unknown>> & { access: "read" | "write" };
  beforeGrant(): Promise<void>;
  message(record: Record<string, unknown>, signal: AbortSignal): Promise<void>;
  /** Runs with the original group description still held, after fresh drain. */
  afterDrain(result: unknown, fence: PrivateProcessFence): Promise<T>;
  signal?: AbortSignal;
  outputLink?: string;
  limits: PrivateProcessLimits;
  cpuAffinity?: readonly number[];
}

type Issuance = Awaited<ReturnType<typeof issuanceRecord>>;

/** One native owner, namespace, cgroup and fixed view. Multiple invocations may
 * overlap; no invocation shares its control socket or process authority. */
export async function runPrivateNativeProcess<T>(input: PrivateProcessInput<T>): Promise<T> {
  const cpuSeconds = privateCpuSeconds(input.limits);
  if (process.geteuid?.() !== 0 || !/^[a-z0-9_-]{1,96}$/u.test(input.name)
    || input.mounts.length > 192
    || Object.values(input.limits).some(value => !Number.isSafeInteger(value) || value < 1)
    || cpuSeconds > 1_000_000_000) throw new Error("Private native process requires bounded root issuance");
  input.signal?.throwIfAborted();
  const local: fs.promises.FileHandle[] = [];
  const base = `${fd(input.root)}/${input.name}`;
  await fs.promises.mkdir(base, { mode: 0o700 });
  const directory = await fs.promises.open(base, DIR); local.push(directory);
  const session = new NativeSession(input, directory);
  let group: fs.promises.FileHandle | undefined, failure: unknown;
  try {
    await buildView(`${fd(directory)}/view`, input);
    await fs.promises.mkdir(`${fd(input.groups)}/${input.name}`);
    group = await fs.promises.open(`${fd(input.groups)}/${input.name}`, DIR); local.push(group);
    const issuance = await issuanceRecord(input, group, cpuSeconds);
    // Written once, before birth; the native owner never widens or replaces them.
    for (const [key, value] of Object.entries(issuance.limits.cgroup)) await fs.promises.writeFile(`${fd(group)}/${key}`, value);
    await publishTerminalEvidenceRecord(fd(directory), "intent.json", issuance);
    await publishTerminalEvidenceRecord(fd(directory), "resources.json", {
      issuanceHash: stableHash(issuance), ...issuance.limits,
    });
    const code = await session.run(group, issuance, cpuSeconds);
    session.stop();
    await drainPrivateGroup(group);
    await session.settled();
    session.assertDrainedResult(code);
    await assertFenced(input, directory, group, issuance);
    return await input.afterDrain(session.result, {
      group, issuanceHash: stableHash(issuance), cancelled: input.signal?.aborted ?? false,
    });
  } catch (error) { failure = error; throw error; }
  finally {
    session.close();
    if (group) await drainPrivateGroup(group);
    await session.settled();
    const cleanup: unknown[] = [];
    try { await publishTerminalEvidenceRecord(fd(directory), "process.json", session.record()); }
    catch (error) { cleanup.push(error); }
    if (group) try { await fs.promises.rmdir(`${fd(input.groups)}/${input.name}`); } catch (error) { cleanup.push(error); }
    for (const handle of local.reverse()) try { await handle.close(); } catch (error) { cleanup.push(error); }
    if (cleanup.length) throw new AggregateError(
      [...(failure === undefined ? [] : [failure]), ...cleanup], "Private scoped process cleanup failed");
  }
}

/** The fixed root filesystem the native owner pivots into. */
async function buildView(view: string, input: PrivateProcessInput<unknown>) {
  await fs.promises.mkdir(view, { mode: 0o755 });
  await fs.promises.chmod(view, 0o755);
  for (const name of ["usr", "dev", "proc", "workspace", "runtime", "execution", "state", "evidence", "inputs"]) {
    await fs.promises.mkdir(`${view}/${name}`, { mode: 0o755 });
    await fs.promises.chmod(`${view}/${name}`, 0o755);
  }
  for (const [name, target] of [["bin", "usr/bin"], ["sbin", "usr/bin"], ["lib", "usr/lib"], ["lib64", "usr/lib"]]) {
    await fs.promises.symlink(target!, `${view}/${name}`);
  }
  if (input.outputLink) {
    if (!/^\/execution\/flow_[a-f0-9]{32}\/outputs\/[a-z]+_[a-f0-9]{32}$/u.test(input.outputLink)) {
      throw new Error(`Private output mount ${input.outputLink} is outside its issued location`);
    }
    await fs.promises.symlink(input.outputLink, `${view}/outputs`);
  }
  for (const [name, bytes] of [
    ["dev/null", ""],
    ["semantic.json", JSON.stringify(input.configuration)],
    ["payload.js", `import fs from "node:fs"; import("/runtime/${input.entry}").then(m=>m.main()).catch(e=>{fs.writeSync(1,JSON.stringify({stage:"error",error:String(e?.stack??e)})+"\\n");process.exitCode=1;});\n`],
  ]) {
    await fs.promises.writeFile(`${view}/${name}`, bytes!, { flag: "wx", mode: 0o444 });
    await fs.promises.chmod(`${view}/${name}`, 0o444);
  }
}

/** The exact identity of this issuance: what runs, where, and within which bounds. */
async function issuanceRecord(input: PrivateProcessInput<unknown>, group: fs.promises.FileHandle, cpuSeconds: number) {
  const cgroup = {
    "memory.max": String(input.limits.memoryBytes),
    "pids.max": String(input.limits.tasks),
    "cpu.max": `${input.limits.cpuQuotaPercent * 1000} 100000`,
    "cpu.weight": String(input.limits.cpuWeight),
  };
  const ws = await input.project.stat(), cg = await group.stat();
  return {
    format: "pi-workflow-private-scoped-process", productionAdmission: false,
    runId: input.runId, admissionHash: input.admissionHash,
    name: input.name, cgroup: { path: await fs.promises.readlink(fd(group)), device: cg.dev, inode: cg.ino },
    project: { device: ws.dev, inode: ws.ino },
    executableHash: sha256(await fs.promises.readFile(input.program)),
    configurationHash: stableHash(input.configuration),
    limits: { wallClockMs: input.limits.wallClockMs, rlimitCpuSeconds: cpuSeconds, cgroup },
    ...(input.cpuAffinity ? { cpuAffinity: input.cpuAffinity } : {}),
    evidence: await Promise.all(input.mounts.map(async mount => {
      const stat = await mount.source.stat();
      return { destination: mount.destination, device: stat.dev, inode: stat.ino };
    })),
  };
}

/** After drain: the group is still a leaf and every issuance record is unchanged. */
async function assertFenced(input: PrivateProcessInput<unknown>, directory: fs.promises.FileHandle,
  group: fs.promises.FileHandle, issuance: Issuance) {
  if ((await fs.promises.readdir(fd(group), { withFileTypes: true })).some(entry => entry.isDirectory())
    || (await fs.promises.readFile(`${fd(group)}/cgroup.max.descendants`, "utf8")).trim() !== "0") {
    throw new Error(`Private scoped process ${input.name} changed its cgroup topology`);
  }
  await publishTerminalEvidenceRecord(fd(directory), "fenced.json", {
    issuanceHash: stableHash(issuance), populated: 0,
    disposition: "issued-group-drained-not-acceptance", cancelled: input.signal?.aborted ?? false,
  });
  const born = await readRootLifecycleRecord(fd(directory), "born.json") as { issuanceHash?: string } | undefined;
  if (stableHash(await readRootLifecycleRecord(fd(directory), "intent.json")) !== stableHash(issuance)
    || (born && born.issuanceHash !== stableHash(issuance))
    || sha256(await fs.promises.readFile(`${fd(directory)}/view/semantic.json`)) !== sha256(JSON.stringify(input.configuration))) {
    throw new Error(`Private scoped process ${input.name} changed its held issuance`);
  }
}

/** The live conversation with one native owner. Its control socket (fd 3)
 * reports lifecycle stages and takes one-letter commands; the worker's stdout
 * reports its own stages and messages. Each side may advance only in order:
 * birth → E, ready → G, inputs → F, frozen → grant (W/U), then messages. */
class NativeSession {
  result: unknown;
  private child?: ReturnType<typeof spawn>;
  private timer?: NodeJS.Timeout;
  private born = false;
  private ready = false;
  private prepared = false;
  private granted = false;
  private drained = false;
  private readonly errors: unknown[] = [];
  private readonly observations: unknown[] = [];
  private readonly controller = new AbortController();
  private readonly pending = new Set<Promise<void>>();
  readonly stop = () => {
    this.controller.abort(new Error("Private scoped process cancelled"));
    if (this.child && !this.child.killed) this.child.kill("SIGTERM");
  };

  constructor(private readonly input: PrivateProcessInput<unknown>, private readonly directory: fs.promises.FileHandle) {}

  /** Spawns the native owner and resolves with its exit code once its stdio closes. */
  run(group: fs.promises.FileHandle, issuance: Issuance, cpuSeconds: number): Promise<number | null> {
    const { input } = this;
    const child = this.child = spawn(input.program, [path.posix.join("/workspace", input.cwdRelative), String(cpuSeconds),
      ...(input.cpuAffinity ? [input.cpuAffinity.length ? input.cpuAffinity.join(",") : "-"] : []),
      ...input.mounts.map(mount => mount.destination)], {
      stdio: ["ignore", "pipe", "pipe", "pipe", input.execution.fd, input.lease.fd,
        group.fd, this.directory.fd, input.identity.fd, input.runtime.fd, input.project.fd,
        input.state.fd, input.evidence.fd, input.inputs.fd, input.capsule.fd,
        ...input.mounts.map(mount => mount.source.fd)],
      env: { PATH: "/usr/bin", LANG: "C.UTF-8" },
    });
    const control = child.stdio[3] as Socket;
    this.consume(control, record => this.onControl(record, control, issuance));
    this.consume(child.stdout!, record => this.onOutput(record, control));
    let stderr = 0;
    child.stderr!.on("data", chunk => {
      stderr += chunk.length;
      if (stderr <= 16_384) this.observations.push({ stderr: String(chunk) });
      else this.fail(new Error("Private scoped stderr bound"));
    });
    input.signal?.addEventListener("abort", this.stop, { once: true });
    this.timer = setTimeout(() => this.fail(new Error("Private scoped process deadline")), input.limits.wallClockMs);
    if (input.signal?.aborted) this.stop();
    return new Promise<number | null>(resolve => {
      child.once("error", error => { this.fail(error); resolve(null); });
      child.once("exit", () => {
        this.controller.abort(new Error("Private scoped native owner exited"));
        // Descendants can hold stdout open. Start the outer fence at exit,
        // rather than waiting for stdio close to begin fencing.
        void drainPrivateGroup(group).catch(error => { this.errors.push(error); });
      });
      child.once("close", resolve);
    });
  }

  /** Resolves once every in-flight message handler has finished. */
  async settled() { await Promise.all([...this.pending]); }

  assertDrainedResult(code: number | null) {
    const { input } = this;
    if (!input.signal?.aborted && (code !== 0 || !this.born || !this.ready || !this.drained || !this.granted || this.result === undefined)) {
      this.errors.push(new Error(`Private scoped process ${input.name} exited ${code} without a drained result`));
    }
    if (this.errors.length) throw new AggregateError(this.errors, "Private scoped process failed; retain for reconciliation");
  }

  close() {
    if (this.timer) clearTimeout(this.timer);
    this.input.signal?.removeEventListener("abort", this.stop);
    this.stop();
  }

  record() {
    return {
      productionAdmission: false, born: this.born, ready: this.ready, granted: this.granted, drained: this.drained,
      observations: this.observations, errors: this.errors.map(String), disposition: "retained-not-retired",
    };
  }

  private fail(error: unknown) { this.errors.push(error); this.stop(); }

  private command(control: Socket, value: string) {
    if (!this.controller.signal.aborted) control.write(value, error => { if (error) this.fail(error); });
  }

  /** Bounded newline-delimited JSON records, each handled in order of arrival. */
  private consume(stream: NodeJS.ReadableStream, action: (value: Record<string, unknown>) => Promise<void>) {
    let bytes = 0, records = 0, text = "", refused = false;
    stream.on("data", chunk => {
      if (refused) return;
      bytes += chunk.length; text += String(chunk);
      if (bytes > 8 * 1024 * 1024 || text.length > 1024 * 1024) {
        refused = true; this.fail(new Error("Private scoped process output bound")); return;
      }
      let end: number;
      while ((end = text.indexOf("\n")) >= 0) {
        if (++records > 8192 || this.pending.size >= 128) {
          refused = true; this.fail(new Error("Private scoped process message bound")); return;
        }
        const line = text.slice(0, end); text = text.slice(end + 1);
        const task = Promise.resolve().then(async () => {
          const value: unknown = JSON.parse(line);
          if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid private scoped record");
          await action(value as Record<string, unknown>);
        }).catch(error => {
          if (!this.input.signal?.aborted) this.errors.push(error);
          else this.observations.push({ cancelledMessage: String(error).slice(0, 1024) });
          this.stop();
        });
        this.pending.add(task);
        void task.finally(() => this.pending.delete(task));
      }
    });
    stream.on("end", () => { if (text) this.fail(new Error("Truncated private scoped record")); });
    stream.on("error", error => this.fail(error));
  }

  private async onControl(record: Record<string, unknown>, control: Socket, issuance: Issuance) {
    const { input, directory } = this;
    this.observations.push({ control: record });
    if (record.stage === "birth" && !this.born) {
      this.born = true;
      await publishTerminalEvidenceRecord(fd(directory), "born.json", { issuanceHash: stableHash(issuance), ...record });
      this.command(control, "E");
    } else if (record.stage === "frozen" && this.prepared && !this.granted) {
      this.granted = true;
      await input.beforeGrant();
      await publishTerminalEvidenceRecord(fd(directory), "access.json", {
        issuanceHash: stableHash(issuance), project: issuance.project, ...input.grant,
      });
      const file = await fs.promises.open(`${fd(input.inputs)}/ready`, "wx", 0o400);
      try { await file.chown(STORAGE_UID, STORAGE_UID); await file.writeFile("ready"); await file.sync(); }
      finally { await file.close(); }
      this.command(control, input.grant.access === "write" ? "W" : "U");
    } else if (record.stage === "drained" && !this.drained) {
      this.drained = true;
      if (record.status !== 0 && !input.signal?.aborted) this.errors.push(new Error(`Private scoped worker exited ${record.status}`));
    } else if (!["gate", "thawed"].includes(String(record.stage))) {
      throw new Error(`Unexpected private scoped owner transition ${JSON.stringify(record.stage)}`);
    }
  }

  private async onOutput(record: Record<string, unknown>, control: Socket) {
    if (record.stage === "pre-exec" && record.dumpable === 0) this.observations.push(record);
    else if (record.stage === "ready" && !this.ready) { this.ready = true; this.command(control, "G"); }
    else if (record.stage === "inputs" && this.ready && !this.prepared) { this.prepared = true; this.command(control, "F"); }
    else if (record.stage === "outcome" && this.result === undefined && this.granted) this.result = record.result;
    else if (record.stage === "error") throw new Error(`Private scoped worker: ${String(record.error).slice(0, 8192)}`);
    else if (this.granted) await this.input.message(record, this.controller.signal);
    else throw new Error("Private scoped worker messaged before its grant");
  }
}
