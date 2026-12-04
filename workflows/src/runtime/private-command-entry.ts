import fs from "node:fs";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { privateEntryHandshake } from "./private-mailbox.js";

/** Runs inside a fresh capability-empty native namespace, never in control.
 * Programs inherit no credential files, sockets, control database or siblings. */
export async function main() {
  const config = await privateEntryHandshake("Private command");
  if (config.role === "proposal-publisher") {
    const { publishPrivateFinal } = await import("./private-final-publisher.js");
    const result = await publishPrivateFinal(config);
    fs.writeSync(1, JSON.stringify({ stage: "outcome", result }) + "\n");
    return;
  }
  if (config.role === "measurement-parser") {
    const { parsePrivateMeasurement } = await import("./private-measurement-parser.js");
    const result = await parsePrivateMeasurement(config);
    fs.writeSync(1, JSON.stringify({ stage: "outcome", result }) + "\n");
    return;
  }
  const { invocation, limits } = config.command;
  const streams = ["stdout", "stderr"].map(name => ({
    name, file: fs.openSync(`/evidence/${name}`, "wx", 0o600),
    hash: createHash("sha256"), bytes: 0,
  }));
  const started = Date.now();
  let status = "completed", timer: NodeJS.Timeout | undefined;
  try {
    const child = spawn(invocation.argv[0], invocation.argv.slice(1), {
      cwd: process.cwd(), detached: true, stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: "/usr/bin", HOME: "/state", TMPDIR: "/state", LANG: "C.UTF-8",
        ...invocation.env },
    });
    const kill = () => {
      if (child.pid) try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    };
    timer = setTimeout(() => { status = "timed-out"; kill(); }, limits.timeoutMs);
    for (const [index, pipe] of [child.stdout!, child.stderr!].entries()) {
      pipe.on("data", (bytes: Buffer) => {
        const stream = streams[index]!;
        const available = limits.outputBytes - streams.reduce((n, s) => n + s.bytes, 0);
        const kept = bytes.subarray(0, Math.max(0, available));
        fs.writeSync(stream.file, kept); stream.hash.update(kept); stream.bytes += kept.length;
        if (kept.length !== bytes.length) { status = "output-limited"; kill(); }
      });
    }
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      // Kill the detached group at leader exit, not stdio close: descendants
      // can retain the pipes indefinitely. Native drain also covers setsid.
      child.once("exit", kill);
      child.once("close", resolve);
    });
    for (const stream of streams) fs.fsyncSync(stream.file);
    fs.writeSync(1, JSON.stringify({ stage: "outcome", result: {
      status, exitCode: code ?? -1, durationMs: Date.now() - started,
      streams: streams.map(s => ({ name: s.name, bytes: s.bytes, hash: `sha256:${s.hash.digest("hex")}` })),
    } }) + "\n");
  } finally {
    clearTimeout(timer);
    for (const stream of streams) fs.closeSync(stream.file);
  }
}
