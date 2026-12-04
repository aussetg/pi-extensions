import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkflowInvocationSnapshot } from "../src/persistence/workflow-invocation.js";
import {
  onPrivateLive, relayPrivateLivePresentation, writePrivateLivePresentation, type PrivateLiveProjection,
} from "../src/runtime/private-live-presentation.js";
import { terminalRunFixture } from "./fixtures/terminal-run.js";

// The control side writes as the storage user (1000); so does this test's
// user. Root custody of the published copy is covered by the publication tests.
const roots: string[] = [];
afterEach(async () => {
  onPrivateLive(undefined);
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "private-live-"));
  roots.push(root);
  const project = path.join(root, "project"), presentation = path.join(root, "presentation");
  await fs.promises.mkdir(project);
  await fs.promises.mkdir(presentation);
  let snapshot!: WorkflowInvocationSnapshot;
  const uuid = "11111111-1111-1111-1111-111111111111";
  const database = terminalRunFixture({
    runDir: root, projectRoot: project, runId: `flow_${"a".repeat(32)}`, sourceObjectId: `obj_${"b".repeat(32)}`,
    status: "queued", readAgent: true, onSnapshot: value => { snapshot = value; },
    liveAuthority: {
      format: "pi-workflow-btrfs-physical-authority", filesystemUuid: uuid, metadataUuid: uuid,
      subvolumeUuid: uuid, parentUuid: "00000000-0000-0000-0000-000000000000",
      receivedUuid: "00000000-0000-0000-0000-000000000000", readOnly: false,
    },
  });
  return { root, presentation, database, snapshot, runId: database.readRun().runId };
}

it("relays the control process's projection once per change and a final picture on stop", async () => {
  const f = await fixture();
  const relayed: PrivateLiveProjection[] = [];
  onPrivateLive(async live => { relayed.push(live); });
  const directory = await fs.promises.open(f.presentation, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    const relay = relayPrivateLivePresentation({ directory, runId: f.runId });
    const writer = writePrivateLivePresentation({ database: f.database, snapshot: f.snapshot, directory: f.presentation });
    await vi.waitFor(() => expect(relayed).toHaveLength(1), { timeout: 3_000 });
    writer.stop();
    await relay.stop();
    // Unchanged pictures are not republished.
    expect(relayed).toHaveLength(1);
    expect(relayed[0]).toMatchObject({ runId: f.runId, status: "queued", resources: [], artifacts: [] });
  } finally {
    await directory.close();
    f.database.close();
  }
});

it("drops a worker file that is a symlink, multiply linked, malformed or for another run", async () => {
  const f = await fixture();
  const relayed: PrivateLiveProjection[] = [];
  onPrivateLive(async live => { relayed.push(live); });
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const target = path.join(f.presentation, "live.json");
  const directory = await fs.promises.open(f.presentation, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    const writer = writePrivateLivePresentation({ database: f.database, snapshot: f.snapshot, directory: f.root });
    writer.stop();
    const valid = await fs.promises.readFile(path.join(f.root, "live.json"), "utf8");
    const attempt = async (prepare: () => Promise<void>) => {
      await fs.promises.rm(target, { force: true });
      await prepare();
      const relay = relayPrivateLivePresentation({ directory, runId: f.runId });
      await relay.stop();
    };
    await attempt(() => fs.promises.symlink(path.join(f.root, "live.json"), target));
    await attempt(async () => {
      await fs.promises.writeFile(target, valid);
      await fs.promises.link(target, path.join(f.root, "second-link"));
    });
    await attempt(() => fs.promises.writeFile(target, "{\"runId\":1}\n"));
    await attempt(() => fs.promises.writeFile(target, valid.replace(f.runId, `flow_${"e".repeat(32)}`)));
    expect(relayed).toEqual([]);
    expect(stderr).toHaveBeenCalled();
    await attempt(() => fs.promises.writeFile(target, valid));
    expect(relayed).toHaveLength(1);
  } finally {
    await directory.close();
    f.database.close();
  }
});
