import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { lockDirectory, tryLockDirectory } from "./directory-lease.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import { PROPOSAL_SETTLEMENT_LIMITS } from "../proposals/settlement-policy.js";
import { DIR, fd } from "./held.js";

const SCHEMA_VERSION = 2;
export type PrivateSettlementStatus =
  "executing" | "accepted" | "applied" | "conflicted" | "rejected" | "abandoned" | "retired";
type Status = PrivateSettlementStatus;
/** Only these hold their project's writer lane; every other row is evidence. */
const LANE: readonly Status[] = ["executing", "accepted"];
/** Hashed into the lane and lineage identity; the root also bounds overlap. */
export interface PrivateSettlementProject { projectRoot: string; filesystemUuid?: string; metadataUuid?: string }
interface SavedSettlement {
  status: Status;
  acceptance: Record<string, unknown> | null;
  application: Record<string, unknown> | null;
  retirement: Record<string, unknown> | null;
}
interface Row {
  admission_hash: string; project_hash: string; project_root: string; status: Status;
  acceptance: string | null; application: string | null; retirement: string | null;
}

const within = (inner: string, outer: string) => inner === outer || inner.startsWith(outer === "/" ? "/" : `${outer}/`);
const overlaps = (a: string, b: string) => within(a, b) || within(b, a);

/** Root-generated state only. Neither public admission nor execution SQLite is
 * opened for writing. This journal records settlement, not physical authority:
 * every physical operation still requires the original live owner's objects.
 *
 * A writer takes its project's lane only for settlement, after authored work.
 * An executing or accepted row blocks every root equal to, inside or above its
 * own; unrelated projects settle independently. The owner keeps `<run>.lane`
 * flocked while its row holds the lane, so a contender that finds that lease
 * free knows the owner is gone: an executing row is then abandoned (nothing
 * was accepted), while an accepted row keeps the lane until its run is
 * relaunched and recovery finishes application. Leaving `work` with the row
 * still executing, by failure or cancellation, abandons it. Accepted lineage
 * stays per project. Fresh physical validation, not the saved row, must precede
 * minting another live application token. */
export async function withPrivateSettlementStore<T>(
  parent: fs.promises.FileHandle, project: PrivateSettlementProject,
  run: { runId: string; admissionHash: string },
  work: (store: PrivateSettlementStore) => Promise<T>,
): Promise<T> {
  return openPrivateSettlementStore(parent, project, run, false, work);
}

/** Reopens only this run's row. A row still in the lane is leased again. */
export async function withRecoveredPrivateSettlementStore<T>(
  parent: fs.promises.FileHandle, project: PrivateSettlementProject,
  run: { runId: string; admissionHash: string },
  work: (store: PrivateSettlementStore) => Promise<T>,
): Promise<T> {
  return openPrivateSettlementStore(parent, project, run, true, work);
}

async function openPrivateSettlementStore<T>(
  parent: fs.promises.FileHandle, project: PrivateSettlementProject,
  run: { runId: string; admissionHash: string }, recover: boolean,
  work: (store: PrivateSettlementStore) => Promise<T>,
): Promise<T> {
  if (process.geteuid?.() !== 0) throw new Error("Private settlement requires root custody");
  const parentStat = await parent.stat();
  if (parentStat.uid || parentStat.gid || (parentStat.mode & 0o022)) throw new Error("Private settlement parent lost custody");
  if (!/^flow_[a-f0-9]{32}$/u.test(run.runId) || !/^sha256:[a-f0-9]{64}$/u.test(run.admissionHash)) {
    throw new Error("Private settlement lost original run identity");
  }
  const root = project.projectRoot;
  if (!path.posix.isAbsolute(root) || path.posix.normalize(root) !== root || (root !== "/" && root.endsWith("/"))) {
    throw new Error(`Private settlement requires a canonical project root, got ${JSON.stringify(root)}`);
  }
  // An old exact-project partition can retain unresolved application. Never
  // silently ignore it when opening the journal. Rebuild/reconcile first.
  const entries = await fs.promises.opendir(fd(parent));
  for await (const entry of entries) {
    if (/^settlement_[a-f0-9]{32}$/u.test(entry.name)
      || /^flow_[a-f0-9]{32}\.source-snapshot\.json$/u.test(entry.name)) {
      throw new Error("Older settlement authority requires reconciliation before writer admission");
    }
  }
  const projectHash = stableHash(project);
  const name = "settlements";
  if (!recover) await fs.promises.mkdir(`${fd(parent)}/${name}`, { mode: 0o700 }).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  const directory = await fs.promises.open(`${fd(parent)}/${name}`, DIR);
  let file: fs.promises.FileHandle | undefined, database: DatabaseSync | undefined;
  let lane: fs.promises.FileHandle | undefined, store: PrivateSettlementStore | undefined, failure: unknown;
  try {
    const stat = await directory.stat();
    if (stat.uid || stat.gid || (stat.mode & 0o7777) !== 0o700) throw new Error("Private settlement directory lost custody");
    // Admission is a short critical section on its own open file description:
    // open, release stale lanes, lease this run's lane, insert. Settlement
    // itself runs outside it, serialized per row by SQLite.
    const admission = await fs.promises.open(`${fd(directory)}/.`, DIR);
    try {
      await lockDirectory(admission, { waitSeconds: 5 });
      const target = `${fd(directory)}/settlement.sqlite`;
      if (recover) {
        file = await fs.promises.open(target, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      } else {
        try { file = await fs.promises.open(target, "wx", 0o600); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          file = await fs.promises.open(target, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        }
      }
      const status = await file.stat();
      if (!status.isFile() || status.nlink !== 1 || status.uid || status.gid || status.size > 256 * 1024 * 1024
        || (status.mode & 0o7777) !== 0o600) throw new Error("Private settlement database lost custody");
      database = new DatabaseSync(target);
      database.exec("PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
      const version = (database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      const tables = (database.prepare("SELECT count(*) AS total FROM sqlite_master").get() as { total: number }).total;
      if (tables && version !== SCHEMA_VERSION) {
        throw new Error("Private settlement journal predates per-project writer lanes; rebuild it before writer admission");
      }
      if (!tables) database.exec(`BEGIN IMMEDIATE;
        CREATE TABLE runs(
          run_id TEXT PRIMARY KEY, admission_hash TEXT NOT NULL, project_hash TEXT NOT NULL, project_root TEXT NOT NULL,
          status TEXT NOT NULL, acceptance TEXT, application TEXT, retirement TEXT);
        CREATE UNIQUE INDEX project_lane ON runs(project_hash) WHERE status IN ('executing','accepted');
        CREATE TABLE lineage(project_hash TEXT PRIMARY KEY, acceptance_hash TEXT NOT NULL);
        PRAGMA user_version=${SCHEMA_VERSION};
        COMMIT;`);
      const count = database.prepare("SELECT count(*) AS total FROM runs").get() as { total: number };
      if (count.total > PROPOSAL_SETTLEMENT_LIMITS.maximumRetentionRows
        || (!recover && count.total === PROPOSAL_SETTLEMENT_LIMITS.maximumRetentionRows)) {
        throw new Error("Private settlement retention requires reconciliation");
      }
      if (recover) {
        const saved = recoveredSettlement(database, run, root, projectHash);
        if (LANE.includes(saved.status)) lane = await leaseLane(directory, run.runId);
        store = new PrivateSettlementStore(database, run.runId, projectHash, saved);
      } else {
        // A duplicate or interrupted run is never a request to reopen workers.
        if (database.prepare("SELECT 1 FROM runs WHERE run_id=?").get(run.runId)) {
          throw new Error(`Private settlement of ${run.runId} already exists; only recovery may reopen it`);
        }
        await releaseStaleLanes(database, directory, root, run.runId);
        lane = await leaseLane(directory, run.runId);
        database.prepare("INSERT INTO runs(run_id,admission_hash,project_hash,project_root,status) VALUES(?,?,?,?,'executing')")
          .run(run.runId, run.admissionHash, projectHash, root);
        await directory.sync(); await parent.sync();
        store = new PrivateSettlementStore(database, run.runId, projectHash);
      }
    } finally { await admission.close(); }
    return await work(store);
  } catch (error) { failure = error; throw error; }
  finally {
    const errors: unknown[] = [];
    if (store?.snapshot().status === "executing") {
      const message = failure === undefined ? null
        : (failure instanceof Error ? failure.message : String(failure)).slice(0, 4096);
      try { store.abandon({ reason: "settlement-ended", error: message }); } catch (error) { errors.push(error); }
    }
    if (lane) {
      if (store && !store.holdsLane()) {
        try { await fs.promises.rmdir(`${fd(directory)}/${run.runId}.lane`); } catch (error) { errors.push(error); }
      }
      try { await lane.close(); } catch (error) { errors.push(error); }
    }
    database?.close();
    await file?.close();
    await directory.close();
    if (errors.length) throw new AggregateError(
      [...(failure === undefined ? [] : [failure]), ...errors], "Private settlement lane release failed");
  }
}

/** Fresh or reopened lane lease for one run. Held only by its live owner. */
async function leaseLane(directory: fs.promises.FileHandle, runId: string) {
  const name = `${fd(directory)}/${runId}.lane`;
  await fs.promises.mkdir(name, { mode: 0o700 }).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  const lane = await fs.promises.open(name, DIR);
  try {
    const stat = await lane.stat();
    if (stat.uid || stat.gid || (stat.mode & 0o7777) !== 0o700) throw new Error("Private settlement lane lost custody");
    if (!await tryLockDirectory(lane)) throw new Error(`Private settlement of ${runId} already has a live owner`);
    return lane;
  } catch (error) { await lane.close(); throw error; }
}

/** Every lane row overlapping `projectRoot` either has a live owner (refuse),
 * is accepted and awaits recovery (refuse), or lost its owner before
 * acceptance and becomes abandoned evidence. Runs under the admission lease. */
async function releaseStaleLanes(database: DatabaseSync, directory: fs.promises.FileHandle, projectRoot: string, contender: string) {
  const rows = database.prepare("SELECT run_id, project_root, status FROM runs WHERE status IN ('executing','accepted')")
    .all() as Array<{ run_id: string; project_root: string; status: Status }>;
  for (const row of rows) {
    if (!overlaps(row.project_root, projectRoot)) continue;
    const name = `${fd(directory)}/${row.run_id}.lane`;
    let lane: fs.promises.FileHandle | undefined;
    try { lane = await fs.promises.open(name, DIR); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    try {
      if (lane && !await tryLockDirectory(lane)) {
        throw new Error(`Writer lane for ${projectRoot} is held by running ${row.run_id} on ${row.project_root}`);
      }
      if (row.status === "accepted") {
        throw new Error(`Writer lane for ${projectRoot} is held by ${row.run_id}, accepted but not yet applied to `
          + `${row.project_root}; relaunch that run to finish its settlement`);
      }
      const evidence = stableJson({ outcome: "abandoned", reason: "owner-lost", releasedBy: contender });
      const updated = database.prepare("UPDATE runs SET status='abandoned', application=? WHERE run_id=? AND status='executing'")
        .run(evidence, row.run_id);
      if (updated.changes !== 1) throw new Error("Private settlement state changed");
      if (lane) await fs.promises.rmdir(name);
    } finally { await lane?.close(); }
  }
}

function recoveredSettlement(
  database: DatabaseSync, run: { runId: string; admissionHash: string }, projectRoot: string, projectHash: string,
): SavedSettlement {
  const row = database.prepare("SELECT * FROM runs WHERE run_id=?").get(run.runId) as Row | undefined;
  if (!row || row.admission_hash !== run.admissionHash || row.project_hash !== projectHash || row.project_root !== projectRoot
    || !["executing", "accepted", "applied", "conflicted", "rejected", "abandoned", "retired"].includes(row.status)
    || database.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok") {
    throw new Error("Private settlement recovery changed original row authority");
  }
  const decode = (source: string | null) => {
    if (source === null) return null;
    if (Buffer.byteLength(source) > 1024 * 1024) throw new Error("Private settlement recovery record exceeds bound");
    const value: unknown = JSON.parse(source);
    if (!value || typeof value !== "object" || Array.isArray(value) || stableJson(value) !== source) {
      throw new Error("Private settlement recovery record is not canonical");
    }
    return value as Record<string, unknown>;
  };
  const saved: SavedSettlement = { status: row.status, acceptance: decode(row.acceptance),
    application: decode(row.application), retirement: decode(row.retirement) };
  if ((saved.status === "executing" && (saved.acceptance || saved.application || saved.retirement))
    || (saved.status === "accepted" && (!saved.acceptance || saved.application || saved.retirement))
    || (["applied", "conflicted"].includes(saved.status) && (!saved.acceptance || !saved.application || saved.retirement))
    || (["rejected", "abandoned"].includes(saved.status) && (saved.acceptance || !saved.application || saved.retirement))
    || (saved.status === "retired" && (!saved.application || !saved.retirement))
    || (["applied", "conflicted", "rejected", "abandoned"].includes(saved.status) && saved.application?.outcome !== saved.status)
    || (saved.status === "retired" && !["applied", "rejected"].includes(String(saved.application?.outcome)))) {
    throw new Error("Private settlement recovery has an inconsistent phase");
  }
  if (saved.acceptance) {
    if (saved.acceptance.projectHash !== projectHash || saved.acceptance.runId !== run.runId
      || saved.acceptance.admissionHash !== run.admissionHash
      || saved.acceptance.disposition !== "accepted-pending-application") {
      throw new Error("Private settlement recovery changed accepted identity");
    }
    // Only a pending acceptance holds the lane. Once applied or conflicted, a
    // later writer may advance the head, but this acceptance must remain on
    // the exact retained predecessor chain.
    const head = database.prepare("SELECT acceptance_hash FROM lineage WHERE project_hash=?").get(projectHash) as {
      acceptance_hash: string;
    } | undefined;
    let cursor: string | null = head?.acceptance_hash ?? null;
    const chain = new Map<string, Record<string, unknown>>();
    for (const value of database.prepare("SELECT acceptance FROM runs WHERE project_hash=? AND acceptance IS NOT NULL").all(projectHash)) {
      const accepted = decode(value.acceptance as string)!;
      if (accepted.projectHash !== projectHash || accepted.disposition !== "accepted-pending-application") {
        throw new Error("Private settlement lineage changed its project");
      }
      const hash = stableHash(accepted);
      if (chain.has(hash)) throw new Error("Private settlement lineage repeats an acceptance");
      chain.set(hash, accepted);
    }
    const wanted = stableHash(saved.acceptance), seen = new Set<string>();
    while (cursor && cursor !== wanted) {
      if (saved.status === "accepted" || seen.has(cursor)) throw new Error("Private settlement recovery lost accepted head");
      seen.add(cursor);
      const accepted = chain.get(cursor);
      if (!accepted || (accepted.predecessorAcceptanceHash !== null
        && typeof accepted.predecessorAcceptanceHash !== "string")) throw new Error("Private settlement lineage is incomplete");
      cursor = accepted.predecessorAcceptanceHash as string | null;
    }
    if (cursor !== wanted) throw new Error("Private settlement recovery lost accepted lineage");
  }
  return saved;
}

export class PrivateSettlementStore {
  private status: Status = "executing";
  private accepted?: object;
  private saved: SavedSettlement = { status: "executing", acceptance: null, application: null, retirement: null };
  constructor(
    private readonly database: DatabaseSync,
    private readonly runId: string,
    private readonly projectHash: string,
    saved?: SavedSettlement,
  ) { if (saved) { this.saved = structuredClone(saved); this.status = saved.status; } }

  snapshot(): SavedSettlement { return structuredClone({ ...this.saved, status: this.status }); }
  holdsLane(): boolean { return LANE.includes(this.status); }

  /** Trusted recovery calls this only after original Q/F, bundle, quota and
   * fresh process absence have been independently revalidated. A clone of the
   * returned token still cannot enter application. */
  recoverAccepted(review: object): object {
    if (this.status !== "accepted" || !this.saved.acceptance || this.accepted) {
      throw new Error("Private recovery requires its original pending acceptance");
    }
    const { predecessorAcceptanceHash, projectHash, disposition, ...original } = this.saved.acceptance;
    if (stableHash(original) !== stableHash(review) || projectHash !== this.projectHash
      || disposition !== "accepted-pending-application"
      || (predecessorAcceptanceHash !== null && typeof predecessorAcceptanceHash !== "string")) {
      throw new Error("Private recovery changed its accepted review");
    }
    this.accepted = Object.freeze(structuredClone(this.saved.acceptance));
    return this.accepted;
  }

  /** The single transaction atomically binds acceptance and its pending apply.
   * Called only after fresh physical and process-absence checks, under custody. */
  accept(evidence: object): object {
    if (this.status !== "executing" || this.accepted) throw new Error("Private acceptance is already consumed");
    const head = this.database.prepare("SELECT acceptance_hash FROM lineage WHERE project_hash=?")
      .get(this.projectHash) as { acceptance_hash: string } | undefined;
    const token = Object.freeze({ ...evidence, predecessorAcceptanceHash: head?.acceptance_hash ?? null,
      projectHash: this.projectHash, disposition: "accepted-pending-application" });
    this.update("executing", "accepted", "acceptance", token, () => {
      this.database.prepare("INSERT INTO lineage(project_hash,acceptance_hash) VALUES(?,?) ON CONFLICT(project_hash) DO UPDATE SET acceptance_hash=excluded.acceptance_hash")
        .run(this.projectHash, stableHash(token));
    });
    this.accepted = token;
    return token;
  }
  assertAccepted(token: object): void {
    if (this.status !== "accepted" || this.accepted !== token) throw new Error("Private apply requires its live accepted token");
  }
  application(token: object, result: { outcome: "applied" | "conflicted"; [key: string]: unknown }): void {
    this.assertAccepted(token);
    this.update("accepted", result.outcome, "application", result);
  }
  reject(evidence: object): void { this.update("executing", "rejected", "application", evidence); }
  /** Settlement ended before acceptance: nothing reached the live tree. */
  abandon(evidence: object): void {
    this.update("executing", "abandoned", "application", { ...evidence, outcome: "abandoned" });
  }
  retire(evidence: object): void {
    if (this.status !== "applied" && this.status !== "rejected") {
      throw new Error("Unapplied private settlement requires reconciliation, not retirement");
    }
    this.update(this.status, "retired", "retirement", evidence);
  }
  private update(before: Status, after: Status, column: "acceptance" | "application" | "retirement", evidence: object,
    sameTransaction?: () => void) {
    const bytes = stableJson(evidence);
    if (Buffer.byteLength(bytes) > 1024 * 1024) throw new Error("Private settlement record exceeds its bound");
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const updated = this.database.prepare(`UPDATE runs SET status=?, ${column}=? WHERE run_id=? AND status=?`)
        .run(after, bytes, this.runId, before);
      if (updated.changes !== 1) throw new Error("Private settlement state changed");
      sameTransaction?.();
      this.database.exec("COMMIT");
      this.status = after;
      this.saved = { ...this.saved, status: after, [column]: JSON.parse(bytes) };
    } catch (error) { this.database.exec("ROLLBACK"); throw error; }
  }
}
