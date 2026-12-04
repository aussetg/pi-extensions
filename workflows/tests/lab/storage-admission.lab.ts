import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { expect, test, vi } from "vitest";
import { WorkflowRunDatabase, WorkflowRunDatabaseReader } from "../../src/persistence/run-database.js";
import { admitWorkflowOrdinaryStorage } from "../../src/runtime/privileged-launcher.js";
import { prepareWorkflowPrivilegedStorageRun } from "../../src/runtime/privileged-run-binding.js";
import { copyStorageDatabase, withStorageAdmissionCustody } from "../../src/runtime/storage-admission-custody.js";
import { recordAdmissionProgress, storageAdmissionFixture } from "./storage-admission-fixture.js";

function identity(target: string) {
  const stat = fs.lstatSync(target);
  return { uid: stat.uid, gid: stat.gid, mode: stat.mode & 0o7777, inode: stat.ino,
    bytes: stat.isFile() ? fs.readFileSync(target).toString("hex") : null };
}

function prepare(f: ReturnType<typeof storageAdmissionFixture>) {
  return prepareWorkflowPrivilegedStorageRun(f.runId, f.policy, { preverifiedRelease: f.release });
}

function quotas(target: string) {
  const reader = WorkflowRunDatabaseReader.open(target);
  try { reader.validateIntegrity(); return reader.listRunStorageQuotas(); } finally { reader.close(); }
}

test("private admission custody rejects a competing owner without releasing the first", async () => {
  const f = storageAdmissionFixture("concurrent-custody");
  const first = await prepare(f);
  const second = await prepare(f);
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const operation = withStorageAdmissionCustody(first, async () => {
    entered();
    await gate;
  });
  try {
    await ready;
    await expect(withStorageAdmissionCustody(second, async () => {
      throw new Error("Competing owner entered");
    })).rejects.toThrow("lease is already held");
    expect(fs.statSync(f.runDirectory).uid).toBe(0);
  } finally {
    release();
    await operation;
    await first.dispose(); await second.dispose();
  }
  expect(fs.statSync(f.runDirectory).uid).toBe(1000);
});

test("ordinary admission uses real validated SQLite and publishes a new storage-owned inode", async () => {
  const f = storageAdmissionFixture("normal");
  const old = await fs.promises.open(f.databasePath, "r");
  const before = identity(f.databasePath);
  try {
    await admitWorkflowOrdinaryStorage(f.runId, { ...f, physical: {
      async admitOrdinaryRunStorage(input) {
        expect(fs.statSync(input.database.databasePath).uid).toBe(0);
        expect(fs.statSync(f.runDirectory).uid).toBe(0);
        const denied = spawnSync("runuser", ["-u", "lab", "--", "cat", f.privateDatabasePath]);
        expect(denied.status).not.toBe(0);
        recordAdmissionProgress(input.database);
        return {} as never; // No physical observation is claimed by this adapter.
      },
    } });
    const after = identity(f.databasePath);
    expect(after.inode).not.toBe(before.inode);
    expect(after).toMatchObject({ uid: 1000, gid: 1000, mode: 0o600 });
    expect((await old.stat()).uid).toBe(1000);
    expect((await old.readFile()).toString("hex")).toBe(before.bytes);
    expect(fs.statSync(f.runDirectory).uid).toBe(1000);
    expect(quotas(f.databasePath)).toHaveLength(1);
    fs.writeFileSync(path.join(f.directory, "identities.json"), JSON.stringify({ before, after }));
  } finally { await old.close(); }
});

test("failed admission preserves root SQLite progress and retries it without reimport", async () => {
  const f = storageAdmissionFixture("retry");
  const before = identity(f.databasePath);
  const failure = new Error("bounded operation interruption");
  await expect(admitWorkflowOrdinaryStorage(f.runId, { ...f, physical: {
    async admitOrdinaryRunStorage({ database }) {
      recordAdmissionProgress(database);
      throw failure;
    },
  } })).rejects.toBe(failure);
  expect(identity(f.databasePath)).toEqual(before);
  expect(quotas(f.privateDatabasePath)).toHaveLength(1);
  await admitWorkflowOrdinaryStorage(f.runId, { ...f, physical: {
    async admitOrdinaryRunStorage({ database }) {
      expect(database.listRunStorageQuotas()).toHaveLength(1);
      return {} as never;
    },
  } });
  expect(quotas(f.databasePath)).toHaveLength(1);
});

test.each(["file", "directory"] as const)("stale %s identity cannot change root fixture metadata", async kind => {
  const f = storageAdmissionFixture(`stale-${kind}`);
  const prepared = await prepare(f);
  const target = kind === "file" ? f.databasePath : f.runDirectory;
  const saved = `${target}.saved`;
  const marker = path.join(f.directory, "root-marker");
  if (kind === "file") fs.writeFileSync(marker, "retained root marker", { mode: 0o600 });
  else fs.mkdirSync(marker, { mode: 0o700 });
  const before = identity(marker);
  fs.renameSync(target, saved);
  fs.renameSync(marker, target);
  try {
    const operation = vi.fn();
    await expect(withStorageAdmissionCustody(prepared, operation)).rejects.toThrow("changed identity");
    expect(operation).not.toHaveBeenCalled();
    expect(identity(target)).toEqual(before);
    fs.writeFileSync(path.join(f.directory, "marker.json"), JSON.stringify({ before, after: identity(target) }));
  } finally { await prepared.dispose(); }
});

test("ancestor change during the callback restores only the held original directory", async () => {
  const f = storageAdmissionFixture("ancestor");
  const prepared = await prepare(f);
  const replacement = path.join(f.policy.userHome, "replacement");
  fs.mkdirSync(replacement, { mode: 0o700 });
  const before = identity(replacement);
  try {
    await expect(withStorageAdmissionCustody(prepared, async () => {
      for (const [from, to] of [[f.policy.agentDir, `${f.policy.agentDir}.saved`], [replacement, f.policy.agentDir]]) {
        const result = spawnSync("runuser", ["-u", "lab", "--", "mv", "--", from, to]);
        expect(result.status, result.stderr.toString()).toBe(0);
      }
    })).rejects.toThrow();
    expect(identity(f.policy.agentDir)).toEqual(before);
    expect(fs.statSync(f.runDirectory.replace("/agent/", "/agent.saved/")).uid).toBe(1000);
    fs.writeFileSync(path.join(f.directory, "marker.json"), JSON.stringify({ before, after: identity(f.policy.agentDir) }));
  } finally { await prepared.dispose(); }
});

test("preexisting writable input descriptor cannot change the validated admission copy", async () => {
  const f = storageAdmissionFixture("held-writer");
  const writer = await fs.promises.open(f.databasePath, "r+");
  const prepared = await prepare(f);
  try {
    await writer.write(Buffer.alloc(16, 0x78), 0, 16, 0);
    await withStorageAdmissionCustody(prepared, async target => {
      const database = WorkflowRunDatabase.open(target);
      try { database.validateIntegrity(); database.checkpointForHandoff(); } finally { database.close(); }
    });
    expect(quotas(f.databasePath)).toHaveLength(0);
    expect((await writer.stat()).ino).not.toBe(fs.statSync(f.databasePath).ino);
  } finally { await writer.close(); await prepared.dispose(); }
});

test("ordinary-owned staging ancestry is rejected before directory ownership changes", async () => {
  const f = storageAdmissionFixture("ancestry-custody");
  const prepared = await prepare(f);
  const before = identity(f.runDirectory);
  fs.chownSync(f.policy.bindingRoot, 1000, 1000);
  try {
    await expect(withStorageAdmissionCustody(prepared, vi.fn())).rejects.toThrow("not root controlled");
    expect(identity(f.runDirectory)).toEqual(before);
  } finally { fs.chownSync(f.policy.bindingRoot, 0, 0); await prepared.dispose(); }
});

test("a database symlink substituted after validation is not followed", async () => {
  const f = storageAdmissionFixture("symlink");
  const prepared = await prepare(f);
  const marker = path.join(f.directory, "root-marker");
  fs.writeFileSync(marker, "root marker", { mode: 0o600 });
  const before = identity(marker);
  fs.renameSync(f.databasePath, `${f.databasePath}.saved`);
  fs.symlinkSync(marker, f.databasePath);
  try {
    await expect(withStorageAdmissionCustody(prepared, vi.fn())).rejects.toThrow("changed identity");
    expect(identity(marker)).toEqual(before);
  } finally { await prepared.dispose(); }
});

test("copy rejects its size boundary and multiple links before reading", async () => {
  const f = storageAdmissionFixture("copy-bounds");
  const source = await fs.promises.open(f.databasePath, "r+");
  const outputPath = path.join(f.directory, "copy.sqlite");
  const output = await fs.promises.open(outputPath, "wx", 0o600);
  try {
    await source.truncate(256 * 1024 * 1024 + 1);
    await expect(copyStorageDatabase(source, output)).rejects.toThrow("unsafe type or size");
    expect(fs.statSync(outputPath).size).toBe(0);
    await source.truncate(16);
    fs.linkSync(f.databasePath, `${f.databasePath}.linked`);
    await expect(copyStorageDatabase(source, output)).rejects.toThrow("unsafe type or size");
    expect(fs.statSync(outputPath).size).toBe(0);
  } finally { await source.close(); await output.close(); }
});

test("a failed metadata release preserves the original operation error and private database", async () => {
  const f = storageAdmissionFixture("release-error");
  const prepared = await prepare(f);
  const operationFailure = new Error("operation interrupted");
  const releaseFailure = new Error("metadata release interrupted");
  const chown = prepared.directoryHandle.chown.bind(prepared.directoryHandle);
  const spy = vi.spyOn(prepared.directoryHandle, "chown").mockImplementation(async (uid, gid) => {
    if (uid === 1000) throw releaseFailure;
    return chown(uid, gid);
  });
  try {
    const result = await withStorageAdmissionCustody(prepared, async () => { throw operationFailure; }).catch(error => error);
    expect(result).toBeInstanceOf(AggregateError);
    expect(result.cause).toBe(operationFailure);
    expect(result.errors).toEqual([operationFailure, releaseFailure]);
    expect(fs.statSync(f.privateDatabasePath).uid).toBe(0);
  } finally { spy.mockRestore(); await prepared.dispose(); }
  const retry = await prepare(f);
  try { await withStorageAdmissionCustody(retry, async () => {}); } finally { await retry.dispose(); }
  expect(fs.statSync(f.runDirectory).uid).toBe(1000);
});

test.each(["intent", "claimed", "imported", "operated", "output-synced", "published", "released"] as const)(
  "interruption after %s preserves a retryable database", async boundary => {
    const f = storageAdmissionFixture(`interrupt-${boundary}`);
    const prepared = await prepare(f);
    try {
      await expect(withStorageAdmissionCustody(prepared, async target => {
        const database = WorkflowRunDatabase.open(target);
        try { recordAdmissionProgress(database); database.checkpointForHandoff(); } finally { database.close(); }
      }, stage => { if (stage === boundary) throw new Error(`interrupt ${stage}`); })).rejects.toThrow(`interrupt ${boundary}`);
    } finally { await prepared.dispose(); }
    const retry = await prepare(f);
    try {
      await withStorageAdmissionCustody(retry, async target => {
        const database = WorkflowRunDatabase.open(target);
        try { recordAdmissionProgress(database); database.checkpointForHandoff(); } finally { database.close(); }
      });
    } finally { await retry.dispose(); }
    expect(quotas(f.databasePath)).toHaveLength(1);
    expect(fs.statSync(f.runDirectory).uid).toBe(1000);
  },
);

test.each(["changed", "zero", "short", "ENOSPC", "EIO"] as const)("bounded copy handles %s I/O", async scenario => {
  const f = storageAdmissionFixture(`copy-${scenario.toLowerCase()}`);
  const source = await fs.promises.open(f.databasePath, "r+");
  const destination = await fs.promises.open(path.join(f.directory, "copy.sqlite"), "wx", 0o600);
  try {
    const write = destination.write.bind(destination);
    const spy = vi.spyOn(destination, "write").mockImplementation((async (buffer: Buffer, offset: number, length: number, position: number) => {
      if (scenario === "zero") return { bytesWritten: 0, buffer };
      if (scenario === "ENOSPC" || scenario === "EIO") throw Object.assign(new Error(scenario), { code: scenario });
      if (scenario === "changed") await source.truncate(16);
      return write(buffer, offset, scenario === "short" ? Math.min(length, 127) : length, position);
    }) as typeof destination.write);
    if (scenario === "short") {
      await copyStorageDatabase(source, destination);
      expect(fs.readFileSync(path.join(f.directory, "copy.sqlite"))).toEqual(fs.readFileSync(f.databasePath));
    } else await expect(copyStorageDatabase(source, destination)).rejects.toThrow();
    spy.mockRestore();
  } finally { await source.close(); await destination.close(); }
});
