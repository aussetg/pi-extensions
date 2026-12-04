import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { HOST_INFERENCE_LIMITS, frameHostRequest, hostRequestFrames, type HostInferenceRunLimits,
  type HostRequestAuthority } from "../agents/host-inference-contract.js";

/** Bounded opaque relay. Concurrent agent calls share one sequential provider
 * channel and durable run budget. Root never deserializes provider requests,
 * responses, or the inference journal. Lifecycle ownership remains with the
 * caller, which must drain the separate issued cgroup before releasing fds. */
export class HostInferenceChannel {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exited: Promise<void>;
  private readonly ready: Promise<Buffer>;
  private waiter?: { resolve(value: Buffer): void; reject(error: Error): void };
  private failure?: Error;
  private buffer = Buffer.alloc(0);
  private ordinal = 0;
  private admittedRequests = 0;
  private outstanding = 0;
  private tail: Promise<void> = Promise.resolve();
  private closing?: Promise<void>;
  private ended = false;
  private readonly startup: NodeJS.Timeout;
  private readonly frames: number;
  private readonly timeoutMs: number;

  constructor(program: string, args: string[], options: SpawnOptionsWithoutStdio & {
    descriptors: number[];
    limits: HostInferenceRunLimits;
  }, private readonly signal?: AbortSignal) {
    const { descriptors, limits, ...spawnOptions } = options;
    this.frames = hostRequestFrames(limits);
    this.timeoutMs = limits.timeoutMs;
    this.child = spawn(program, args, {
      ...spawnOptions, stdio: ["pipe", "pipe", "pipe", ...descriptors],
    }) as ChildProcessWithoutNullStreams;
    this.ready = this.next();
    void this.ready.catch(() => {});
    this.startup = setTimeout(() => this.fail("Host inference startup deadline"), 15_000);
    this.exited = new Promise(resolve => {
      this.child.once("error", () => { this.fail("Host inference could not start"); resolve(); });
      this.child.once("exit", code => {
        this.ended = true;
        clearTimeout(this.startup);
        if (!this.closing || code !== 0 || this.buffer.length || this.waiter) {
          this.fail("Host inference exited without a complete reply");
        }
        resolve();
      });
    });
    this.child.stdin.on("error", () => this.fail("Host inference input closed"));
    this.child.stdout.on("data", (chunk: Buffer) => {
      if (this.failure) return;
      this.buffer = Buffer.concat([this.buffer, chunk]);
      if (this.buffer.length > HOST_INFERENCE_LIMITS.bytes + 1) {
        this.fail("Host inference output exceeds bound"); return;
      }
      const end = this.buffer.indexOf(10);
      if (end < 0) return;
      if (!this.waiter || end !== this.buffer.length - 1) {
        this.fail("Unexpected host inference output"); return;
      }
      const waiter = this.waiter;
      this.waiter = undefined;
      const line = this.buffer.subarray(0, end);
      this.buffer = Buffer.alloc(0);
      if (this.ordinal === 0) clearTimeout(this.startup);
      waiter.resolve(line);
    });
    // Discard provider diagnostics rather than relaying credential-bearing
    // errors. Even stderr is bounded, and an emitted diagnostic is terminal.
    this.child.stderr.on("data", () => this.fail("Host inference failed; journal retained"));
    signal?.addEventListener("abort", this.abort, { once: true });
    if (signal?.aborted) this.abort();
  }

  /** Cancellation is channel-wide and belongs to the launcher's run signal:
   * one provider stream serves every lane, so no single call can abort it. */
  async request(bytes: Buffer, authority: HostRequestAuthority): Promise<Buffer> {
    if (this.closing || this.failure || this.ended) throw this.failure ?? new Error("Host inference is closed");
    if (bytes.length > HOST_INFERENCE_LIMITS.bytes || bytes.includes(10)) {
      this.fail("Invalid host inference request"); throw this.failure;
    }
    if (++this.admittedRequests > this.frames) {
      this.fail("Host inference request limit"); throw this.failure;
    }
    // No mutable caller buffer or unbounded queue is retained. At most the
    // remaining run request allowance can wait behind the active provider call.
    const input = frameHostRequest(bytes, authority);
    this.outstanding++;
    const task = this.tail.then(async () => {
      if (this.failure || this.closing || this.ended) throw this.failure ?? new Error("Host inference is closed");
      return await this.exchange(input);
    });
    this.tail = task.then(() => {}, () => {});
    try { return await task; }
    finally { this.outstanding--; }
  }

  private async exchange(bytes: Buffer): Promise<Buffer> {
    let timer: NodeJS.Timeout | undefined;
    try {
      if ((await this.ready).toString() !== "ready") this.fail("Invalid host inference readiness");
      if (this.failure) throw this.failure;
      if (++this.ordinal > this.frames) throw new Error("Host inference request limit");
      this.signal?.throwIfAborted();
      const response = this.next();
      timer = setTimeout(() => this.fail("Host inference request deadline"), this.timeoutMs + 5000);
      this.child.stdin.write(Buffer.concat([bytes, Buffer.from("\n")]));
      const reply = await response;
      this.signal?.throwIfAborted();
      return reply;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      clearTimeout(this.startup);
      if (this.waiter || this.outstanding) this.fail("Host inference closed with a pending request");
      if (!this.failure) this.child.stdin.end();
      // No descendants are permitted by the native profile. The root caller
      // still independently drains the held cgroup after this exact child.
      const kill = setTimeout(() => { if (!this.ended) this.child.kill("SIGKILL"); }, 5000);
      try { await this.exited; }
      finally {
        clearTimeout(kill);
        await this.tail;
        this.signal?.removeEventListener("abort", this.abort);
      }
      if (this.failure) throw this.failure;
    })();
    return this.closing;
  }

  private next(): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      if (this.failure || this.ended) reject(this.failure ?? new Error("Host inference exited"));
      else this.waiter = { resolve, reject };
    });
  }
  private abort = () => this.fail("Host inference cancelled");
  private fail(message: string) {
    this.failure ??= new Error(message);
    this.waiter?.reject(this.failure); this.waiter = undefined;
    if (!this.ended) this.child.kill("SIGTERM");
  }
}
