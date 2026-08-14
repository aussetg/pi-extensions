import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { workflowRunRoot } from "./paths.js";
import {
  WorkflowRunDatabaseCorruptionError,
  WorkflowRunDatabaseReader,
} from "./run-database.js";
import type { WorkflowRunRecord } from "./run-database-types.js";

const RUN_ID = /^flow_[a-f0-9]{32}$/u;
const CATALOG_CACHE_LIMIT = 512;
const CATALOG_READ_CONCURRENCY = 32;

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
 * or deletion forces the next list to reopen that one database.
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
  mutationBlobs: string;
  artifacts: string;
  outputs: string;
}

export interface WorkflowRunCatalogEntry {
  runId: string;
  paths: WorkflowRunPaths;
  run?: WorkflowRunRecord;
  error?: string;
}

export class WorkflowRunCatalog {
  readonly root: string;
  constructor(root = workflowRunRoot()) { this.root = path.resolve(root); }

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

  async list(): Promise<WorkflowRunCatalogEntry[]> {
    let root: fs.Stats;
    try { root = await fs.promises.lstat(this.root); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    if (!root.isDirectory() || root.isSymbolicLink()) {
      throw new Error("Unsafe workflow run root");
    }
    let entries: fs.Dirent[];
    entries = await fs.promises.readdir(this.root, { withFileTypes: true });
    const directories = entries.filter(entry =>
      entry.isDirectory()
      && !entry.isSymbolicLink()
      && RUN_ID.test(entry.name));
    const retained = new Set(directories.map(entry =>
      workflowRunPaths(this.root, entry.name).database));
    pruneCatalogCache(this.root, retained);
    const result: WorkflowRunCatalogEntry[] = [];
    for (
      let offset = 0;
      offset < directories.length;
      offset += CATALOG_READ_CONCURRENCY
    ) {
      const batch = directories.slice(
        offset,
        offset + CATALOG_READ_CONCURRENCY,
      );
      result.push(...await Promise.all(batch.map(entry =>
        readCatalogEntry(this.root, entry.name))));
    }
    return result.sort((left, right) => Date.parse(right.run?.createdAt ?? "") - Date.parse(left.run?.createdAt ?? "")
      || right.runId.localeCompare(left.runId));
  }

  async resolve(reference: string): Promise<WorkflowRunCatalogEntry> {
    if (!/^(?:flow_)?[a-f0-9]{4,32}$/u.test(reference)) throw new TypeError("Invalid workflow run reference");
    const entries = await this.list();
    const exact = entries.find(entry => entry.runId === reference);
    if (exact) return exact;
    const body = reference.startsWith("flow_") ? reference.slice(5) : reference;
    const matches = entries.filter(entry => entry.runId.slice(5).startsWith(body));
    if (matches.length !== 1) throw new Error(matches.length ? `Ambiguous workflow run ${reference}` : `Unknown workflow run ${reference}`);
    return matches[0]!;
  }

  async delete(runId: string): Promise<void> {
    if (!RUN_ID.test(runId)) throw new TypeError("Invalid workflow run id");
    await this.assertNotRetained(runId);
    const target = workflowRunPaths(this.root, runId).root;
    catalogCache.delete(workflowRunPaths(this.root, runId).database);
    const quarantine = path.join(this.root, `.deleting-${runId}-${crypto.randomUUID()}`);
    await fs.promises.rename(target, quarantine);
    await makeRemovable(quarantine);
    await fs.promises.rm(quarantine, { recursive: true, force: false });
  }

  async assertNotRetained(runId: string): Promise<void> {
    if (!RUN_ID.test(runId)) throw new TypeError("Invalid workflow run id");
    for (const entry of await this.list()) {
      if (entry.runId === runId) continue;
      const replayPath = path.join(entry.paths.context, "replay.json");
      let replay: unknown;
      try {
        replay = JSON.parse(await fs.promises.readFile(replayPath, "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (
        replay
        && typeof replay === "object"
        && !Array.isArray(replay)
        && (replay as Record<string, unknown>).fresh === false
        && (replay as Record<string, unknown>).sourceRunId === runId
      ) {
        throw new Error(
          `Workflow run ${runId} is retained by replay ${entry.runId}`,
        );
      }
    }
  }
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
    mutationBlobs: path.join(root, "mutation-blobs"),
    artifacts: path.join(root, "artifacts"),
    outputs: path.join(root, "outputs"),
  };
}

export function workflowShortRunIds(runIds: readonly string[]): ReadonlyMap<string, string> {
  const result = new Map<string, string>();
  for (const runId of runIds) {
    const body = runId.slice(5);
    let length = 8;
    while (length < 32 && runIds.some(other => other !== runId && other.slice(5).startsWith(body.slice(0, length)))) length += 2;
    result.set(runId, body.slice(0, length));
  }
  return result;
}

async function readCatalogEntry(
  catalogRoot: string,
  runId: string,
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
      });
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
): void {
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

async function makeRemovable(target: string): Promise<void> {
  const stat = await fs.promises.lstat(target);
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    await fs.promises.chmod(target, 0o700);
    for (const name of await fs.promises.readdir(target)) await makeRemovable(path.join(target, name));
  } else if (!stat.isSymbolicLink()) await fs.promises.chmod(target, 0o600).catch(() => undefined);
}

function bounded(error: unknown): string {
  return Array.from((error instanceof Error ? error.message : String(error)).replace(/[\u0000-\u001f\u007f]/gu, " ")).slice(0, 512).join("");
}
