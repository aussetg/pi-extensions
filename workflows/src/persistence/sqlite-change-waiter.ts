import fs from "node:fs";
import path from "node:path";

export interface SqliteDataVersionSource {
  readonly databasePath: string;
  dataVersion(): number;
}

export type SqliteCommitWaitResult =
  | { kind: "changed"; dataVersion: number }
  | { kind: "timeout" }
  | { kind: "aborted" };

/**
 * Turns Linux directory notifications into cross-connection SQLite commit
 * notifications. SQLite remains authoritative; inotify is only a wake edge.
 */
export class SqliteChangeWaiter implements Disposable {
  readonly databasePath: string;
  private readonly watcher: fs.FSWatcher;
  private readonly names: ReadonlySet<string>;
  private readonly waiters = new Set<() => void>();
  private sequence = 0;
  private closed = false;
  private failure?: Error;

  constructor(databasePathInput: string) {
    this.databasePath = path.resolve(databasePathInput);
    const basename = path.basename(this.databasePath);
    this.names = new Set([
      basename,
      `${basename}-wal`,
      `${basename}-shm`,
    ]);
    this.watcher = fs.watch(
      path.dirname(this.databasePath),
      { persistent: false, encoding: "utf8" },
      (_event, filename) => {
        if (filename === null || this.names.has(filename)) this.wake();
      },
    );
    this.watcher.on("error", error => {
      if (this.closed) return;
      this.failure = error;
      this.wake();
    });
  }

  async waitForCommit(
    source: SqliteDataVersionSource,
    observedDataVersion: number,
    options: {
      timeoutMs: number;
      signal?: AbortSignal;
    },
  ): Promise<SqliteCommitWaitResult> {
    if (path.resolve(source.databasePath) !== this.databasePath) {
      throw new Error("SQLite change source differs from watched database");
    }
    if (!Number.isSafeInteger(observedDataVersion)
      || observedDataVersion < 0) {
      throw new TypeError("Observed SQLite data version is invalid");
    }
    if (!Number.isSafeInteger(options.timeoutMs)
      || options.timeoutMs < 1
      || options.timeoutMs > 43_200_000) {
      throw new TypeError("SQLite change wait timeout is invalid");
    }
    const deadline = Date.now() + options.timeoutMs;
    for (;;) {
      if (options.signal?.aborted || this.closed) {
        return { kind: "aborted" };
      }
      if (this.failure) {
        throw new Error("SQLite change watcher failed", {
          cause: this.failure,
        });
      }
      const checkpoint = this.sequence;
      const dataVersion = source.dataVersion();
      if (dataVersion !== observedDataVersion) {
        return { kind: "changed", dataVersion };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { kind: "timeout" };
      const edge = await this.waitForEdge(
        checkpoint,
        remaining,
        options.signal,
      );
      if (edge !== "edge") return { kind: edge };
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.watcher.close();
    this.wake();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  private async waitForEdge(
    checkpoint: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<"edge" | "timeout" | "aborted"> {
    if (this.sequence !== checkpoint) return "edge";
    if (signal?.aborted || this.closed) return "aborted";
    return await new Promise(resolve => {
      let settled = false;
      const timer = setTimeout(() => finish("timeout"), timeoutMs);
      timer.unref?.();
      const changed = () => finish("edge");
      const aborted = () => finish("aborted");
      this.waiters.add(changed);
      signal?.addEventListener("abort", aborted, { once: true });

      const finish = (result: "edge" | "timeout" | "aborted") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(changed);
        signal?.removeEventListener("abort", aborted);
        resolve(result);
      };

      if (this.sequence !== checkpoint) changed();
      else if (signal?.aborted || this.closed) aborted();
    });
  }

  private wake(): void {
    this.sequence++;
    for (const waiter of [...this.waiters]) waiter();
  }
}
