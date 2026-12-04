import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { workflowRunRoot } from "./paths.js";
import {
  WorkflowRunDatabaseCorruptionError,
  WorkflowRunDatabaseReader,
} from "./run-database.js";
import type { WorkflowRunRecord } from "./run-database-types.js";
import { PrivateRunPresentation } from "../runtime/private-run-publication.js";

const RUN_ID = /^flow_[a-f0-9]{32}$/u;
const CATALOG_CACHE_LIMIT = 512;
const CATALOG_READ_CONCURRENCY = 32;
type CatalogReadMode = "lookup" | "scan";

interface WorkflowRunCatalogCacheEntry {
  catalogRoot: string;
  fingerprint: string;
  entry: WorkflowRunCatalogEntry;
}

interface WorkflowRunCatalogLoad {
  entry: WorkflowRunCatalogEntry;
  cacheable: boolean;
}

interface WorkflowRunCatalogPendingLoad {
  fingerprint: string;
  promise: Promise<WorkflowRunCatalogLoad>;
}

/*
 * Every catalog instance shares this bounded read-through cache. Run
 * databases are content-authoritative; the cache key includes the durable
 * database and WAL identities, so a commit, checkpoint, replacement, repair,
 * or deletion forces the next read to reopen that one database. Scans fill
 * free slots but never evict: a history larger than the cache must not
 * displace entries it is about to reuse, or a run opened by a focused lookup.
 */
const catalogCache = new Map<string, WorkflowRunCatalogCacheEntry>();
const catalogLoads = new Map<string, WorkflowRunCatalogPendingLoad>();

export interface WorkflowRunPaths {
  root: string;
  database: string;
  source: string;
  context: string;
  invocation: string;
  staticResources: string;
  sessions: string;
  trees: string;
  artifacts: string;
  outputs: string;
}

export interface WorkflowRunCatalogEntry {
  runId: string;
  paths: WorkflowRunPaths;
  /** Effective run: private runs carry their published status, not the
   * admitted queued image stored in run.sqlite. */
  run?: WorkflowRunRecord;
  error?: string;
}

export class WorkflowRunCatalog {
  readonly root: string;
  readonly privateRuns: PrivateRunPresentation;
  constructor(root = workflowRunRoot(), options: { privateRuns?: PrivateRunPresentation } = {}) {
    this.root = path.resolve(root);
    this.privateRuns = options.privateRuns ?? new PrivateRunPresentation();
  }

  /** Effective status of a run record read from run.sqlite. Status readers
   * use this (or catalog entries) instead of the raw record. */
  async present(run: WorkflowRunRecord): Promise<WorkflowRunRecord> {
    return await this.privateRuns.present(run);
  }

  /** One exact run, with the same effective status as list(). */
  async read(runId: string): Promise<WorkflowRunCatalogEntry> {
    if (!RUN_ID.test(runId)) throw new TypeError("Invalid workflow run id");
    return await this.effective(await readCatalogEntry(this.root, runId));
  }

  private async effective(entry: WorkflowRunCatalogEntry): Promise<WorkflowRunCatalogEntry> {
    if (!entry.run) return entry;
    try { return { ...entry, run: await this.privateRuns.present(entry.run) }; }
    catch (error) {
      return { runId: entry.runId, paths: entry.paths,
        error: `Private run presentation is unavailable or invalid: ${bounded(error)}` };
    }
  }

  async ensureRoot(): Promise<void> {
    await fs.promises.mkdir(this.root, { recursive: true, mode: 0o700 });
    const stat = await fs.promises.lstat(this.root);
    assertRunRoot(stat);
    if (stat.uid === (process.geteuid?.() ?? -1)) {
      await fs.promises.chmod(this.root, 0o700);
    } else {
      await fs.promises.access(
        this.root,
        fs.constants.W_OK | fs.constants.X_OK,
      );
    }
  }

  allocate(): { runId: string; paths: WorkflowRunPaths } {
    const runId = `flow_${crypto.randomBytes(16).toString("hex")}`;
    return { runId, paths: workflowRunPaths(this.root, runId) };
  }

  /** Directory identities only; no SQLite or private presentation reads. */
  async listIds(): Promise<string[]> {
    const ids = await catalogRootExists(this.root)
      ? (await fs.promises.readdir(this.root, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && RUN_ID.test(entry.name))
        .map(entry => entry.name).sort()
      : [];
    pruneCatalogCache(this.root, new Set(ids.map(runId => workflowRunPaths(this.root, runId).database)));
    return ids;
  }

  async shortId(runId: string): Promise<string> {
    if (!RUN_ID.test(runId)) throw new TypeError("Invalid workflow run id");
    return shortRunId(runId, await this.listIds());
  }

  async list(): Promise<WorkflowRunCatalogEntry[]> {
    const ids = await this.listIds();
    const result: WorkflowRunCatalogEntry[] = [];
    for (
      let offset = 0;
      offset < ids.length;
      offset += CATALOG_READ_CONCURRENCY
    ) {
      const batch = ids.slice(
        offset,
        offset + CATALOG_READ_CONCURRENCY,
      );
      result.push(...await Promise.all(batch.map(async runId =>
        await this.effective(await readCatalogEntry(this.root, runId, "scan")))));
    }
    return result.sort((left, right) => Date.parse(right.run?.createdAt ?? "") - Date.parse(left.run?.createdAt ?? "")
      || right.runId.localeCompare(left.runId));
  }

  async resolve(reference: string): Promise<WorkflowRunCatalogEntry> {
    if (!/^(?:flow_)?[a-f0-9]{4,32}$/u.test(reference)) throw new TypeError("Invalid workflow run reference");
    const body = reference.startsWith("flow_") ? reference.slice(5) : reference;
    if (body.length === 32) {
      const runId = `flow_${body}`;
      if (await catalogRootExists(this.root)) {
        let stat: fs.Stats | undefined;
        try { stat = await fs.promises.lstat(workflowRunPaths(this.root, runId).root); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        if (stat?.isDirectory() && !stat.isSymbolicLink()) return this.read(runId);
      }
      throw new Error(`Unknown workflow run ${reference}`);
    }
    const matches = (await this.listIds()).filter(runId => runId.slice(5).startsWith(body));
    if (matches.length !== 1) throw new Error(matches.length ? `Ambiguous workflow run ${reference}` : `Unknown workflow run ${reference}`);
    return this.read(matches[0]!);
  }

}

async function catalogRootExists(root: string): Promise<boolean> {
  let stat: fs.Stats;
  try { stat = await fs.promises.lstat(root); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe workflow run root");
  return true;
}

function assertRunRoot(stat: fs.Stats): void {
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Unsafe workflow run root");
  }
  const uid = process.geteuid?.() ?? -1;
  const gid = process.getegid?.() ?? -1;
  const mode = stat.mode & 0o7777;
  if (
    (stat.uid === uid && mode === 0o700)
    || (
      uid !== 0
      && stat.uid === 0
      && stat.gid === gid
      && mode === 0o1770
    )
  ) {
    return;
  }
  throw new Error("Workflow run root has unsafe custody");
}

export function workflowRunPaths(rootInput: string, runId: string): WorkflowRunPaths {
  if (!RUN_ID.test(runId)) throw new TypeError("Invalid workflow run id");
  const root = path.join(path.resolve(rootInput), runId);
  const context = path.join(root, "context");
  return {
    root,
    database: path.join(root, "run.sqlite"),
    source: path.join(root, "source.flow.ts"),
    context,
    invocation: path.join(context, "invocation.json"),
    staticResources: path.join(context, "static-resources.json"),
    sessions: path.join(root, "sessions"),
    trees: path.join(root, "trees"),
    artifacts: path.join(root, "artifacts"),
    outputs: path.join(root, "outputs"),
  };
}

export function workflowShortRunIds(runIds: readonly string[]): ReadonlyMap<string, string> {
  return new Map(runIds.map(runId => [runId, shortRunId(runId, runIds)]));
}

function shortRunId(runId: string, runIds: readonly string[]): string {
  const body = runId.slice(5);
  let length = 8;
  while (length < 32 && runIds.some(other => other !== runId && other.slice(5).startsWith(body.slice(0, length)))) length += 2;
  return body.slice(0, length);
}

async function readCatalogEntry(
  catalogRoot: string,
  runId: string,
  mode: CatalogReadMode = "lookup",
): Promise<WorkflowRunCatalogEntry> {
  const paths = workflowRunPaths(catalogRoot, runId);
  const key = paths.database;
  const fingerprint = await databaseFingerprint(paths.database);
  const cached = catalogCache.get(key);
  if (cached?.fingerprint === fingerprint) {
    touchCatalogCache(key, cached);
    return cloneCatalogEntry(cached.entry);
  }
  if (cached) catalogCache.delete(key);

  let pending = catalogLoads.get(key);
  if (!pending || pending.fingerprint !== fingerprint) {
    const promise = Promise.resolve().then(() =>
      loadCatalogEntry(runId, paths));
    pending = { fingerprint, promise };
    catalogLoads.set(key, pending);
  }
  try {
    const loaded = await pending.promise;
    if (loaded.cacheable) {
      writeCatalogCache(key, {
        catalogRoot,
        fingerprint,
        entry: loaded.entry,
      }, mode);
    }
    return cloneCatalogEntry(loaded.entry);
  } finally {
    if (catalogLoads.get(key) === pending) catalogLoads.delete(key);
  }
}

function loadCatalogEntry(
  runId: string,
  paths: WorkflowRunPaths,
): WorkflowRunCatalogLoad {
  let reader: WorkflowRunDatabaseReader | undefined;
  try {
    reader = WorkflowRunDatabaseReader.open(paths.database);
    const run = reader.readRun();
    if (run.runId !== runId) {
      return {
        entry: {
          runId,
          paths,
          error: "Run directory and database identity differ",
        },
        cacheable: true,
      };
    }
    return {
      entry: { runId, paths, run },
      cacheable: true,
    };
  } catch (error) {
    return {
      entry: { runId, paths, error: bounded(error) },
      cacheable: stableCatalogError(error),
    };
  } finally {
    reader?.close();
  }
}

async function databaseFingerprint(databasePath: string): Promise<string> {
  /*
   * SQLite durable changes touch either the main database or its WAL.
   * The shared-memory file is deliberately excluded because read-only
   * connections can change it without changing durable data.
   */
  return (await Promise.all([
    fileFingerprint(databasePath),
    fileFingerprint(`${databasePath}-wal`),
  ])).join("|");
}

async function fileFingerprint(target: string): Promise<string> {
  try {
    const stat = await fs.promises.stat(target, { bigint: true });
    return [
      stat.dev,
      stat.ino,
      stat.mode,
      stat.size,
      stat.mtimeNs,
      stat.ctimeNs,
    ].join(":");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return `unavailable:${code ?? bounded(error)}`;
  }
}

function stableCatalogError(error: unknown): boolean {
  if (error instanceof WorkflowRunDatabaseCorruptionError) return true;
  return new Set(["EACCES", "ENOENT", "ENOTDIR"]).has(
    (error as NodeJS.ErrnoException).code ?? "",
  );
}

function cloneCatalogEntry(
  entry: WorkflowRunCatalogEntry,
): WorkflowRunCatalogEntry {
  return {
    runId: entry.runId,
    paths: { ...entry.paths },
    ...(entry.run ? { run: structuredClone(entry.run) } : {}),
    ...(entry.error ? { error: entry.error } : {}),
  };
}

function touchCatalogCache(
  key: string,
  entry: WorkflowRunCatalogCacheEntry,
): void {
  catalogCache.delete(key);
  catalogCache.set(key, entry);
}

function writeCatalogCache(
  key: string,
  entry: WorkflowRunCatalogCacheEntry,
  mode: CatalogReadMode,
): void {
  if (mode === "scan" && !catalogCache.has(key) && catalogCache.size >= CATALOG_CACHE_LIMIT) return;
  touchCatalogCache(key, entry);
  while (catalogCache.size > CATALOG_CACHE_LIMIT) {
    const oldest = catalogCache.keys().next().value as string | undefined;
    if (!oldest) break;
    catalogCache.delete(oldest);
  }
}

function pruneCatalogCache(
  catalogRoot: string,
  retained: ReadonlySet<string>,
): void {
  for (const [key, entry] of catalogCache) {
    if (entry.catalogRoot === catalogRoot && !retained.has(key)) {
      catalogCache.delete(key);
    }
  }
}

function bounded(error: unknown): string {
  return Array.from((error instanceof Error ? error.message : String(error)).replace(/[\u0000-\u001f\u007f]/gu, " ")).slice(0, 512).join("");
}
