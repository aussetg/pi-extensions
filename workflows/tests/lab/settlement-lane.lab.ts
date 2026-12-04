import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { expect, test } from "vitest";
import { withPrivateSettlementStore } from "../../src/runtime/private-settlement-store.js";
import { stableHash } from "../../src/utils/hashes.js";

// Actual root custody, SQLite and descriptor-held flock. These state-only
// specimens issue no workers and do not attest physical acceptance or absence.
const run = (name: string) => ({ runId: `flow_${stableHash(name).slice(7, 39)}`, admissionHash: stableHash(name) });
async function fixture(name: string, body: (root: string, parent: fs.promises.FileHandle) => Promise<object>) {
  expect(process.geteuid?.()).toBe(0);
  const base = process.env.PI_SETTLEMENT_LANE_LAB_ROOT!;
  expect(base.startsWith("/lab/workspaces/settlement-lane-")).toBe(true);
  const root = path.join(base, name);
  await fs.promises.mkdir(root, { mode: 0o700 });
  const parent = await fs.promises.open(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const result = await body(root, parent);
    await fs.promises.writeFile(path.join(root, "result.json"), JSON.stringify({
      productionAdmission: false, evidence: "root-state-and-lock-not-physical-settlement", ...result,
    }), { mode: 0o600 });
  } finally { await parent.close(); }
}

test("per-project lane: an unapplied acceptance fences overlapping roots only", async () => {
  await fixture("accepted", async (_root, parent) => {
    await withPrivateSettlementStore(parent, { projectRoot: "/project" }, run("accepted"), async store => {
      store.accept({ syntheticFinalHash: stableHash("state-only") });
    });
    let admitted = 0;
    for (const projectRoot of ["/project", "/project/sub", "/"]) {
      await expect(withPrivateSettlementStore(parent, { projectRoot }, run(`accepted-${projectRoot}`), async () => { admitted++; }))
        .rejects.toThrow("accepted but not yet applied");
    }
    expect(admitted).toBe(0);
    await withPrivateSettlementStore(parent, { projectRoot: "/unrelated" }, run("accepted-unrelated"), async store => {
      admitted++; store.reject({ outcome: "rejected" }); store.retire({});
    });
    return { refusedRoots: 3, unrelatedAdmitted: admitted === 1 };
  });
});

test.each(["failed", "conflicted"] as const)("per-project lane: a %s settlement does not block the next writer", async status => {
  await fixture(status, async (_root, parent) => {
    await withPrivateSettlementStore(parent, { projectRoot: "/project" }, run(status), async store => {
      if (status === "failed") throw new Error("synthetic verification failure");
      store.application(store.accept({ syntheticFinalHash: stableHash("state-only") }), { outcome: "conflicted" });
    }).catch(error => { if (status !== "failed") throw error; });
    await withPrivateSettlementStore(parent, { projectRoot: "/project" }, run(`${status}-next`), async store => {
      store.reject({ outcome: "rejected" }); store.retire({});
    });
    return { status, nextWriterAdmitted: true };
  });
});

test.each(["executing", "accepted"] as const)("per-project lane: a live %s owner, then its SIGKILL", async phase => {
  await fixture(`owner-loss-${phase}`, async (root, parent) => {
    const childRun = run(`owner-loss-${phase}`);
    const modulePath = path.resolve("test-native/src/runtime/private-settlement-store.js");
    const script = `
      import fs from "node:fs";
      import { pathToFileURL } from "node:url";
      const { withPrivateSettlementStore } = await import(pathToFileURL(process.argv[1]).href);
      const parent = await fs.promises.open(process.argv[2], fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      const held = setInterval(() => {}, 1000);
      try {
        await withPrivateSettlementStore(parent, { projectRoot: "/project" }, JSON.parse(process.argv[3]), async store => {
          if (process.argv[4] === "accepted") store.accept({ syntheticFinalHash: "state-only-no-physical-acceptance" });
          process.stdout.write("lane-ready\\n");
          await new Promise(() => {});
        });
      } finally { clearInterval(held); await parent.close(); }
    `;
    const child = spawn("/usr/bin/node", ["--input-type=module", "-e", script, modulePath, root, JSON.stringify(childRun), phase],
      { stdio: ["ignore", "pipe", "pipe"], env: { PATH: "/usr/bin", LANG: "C.UTF-8" } });
    let diagnostics = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => { diagnostics = `${diagnostics}${chunk}`.slice(-8192); });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        let stdout = "";
        const deadline = setTimeout(() => reject(new Error(`Root lane owner not ready: ${diagnostics}`)), 10000);
        child.stdout.on("data", chunk => {
          stdout = `${stdout}${chunk}`.slice(-1024);
          if (stdout.includes("lane-ready\n")) { clearTimeout(deadline); resolve(); }
        });
        child.once("exit", () => { clearTimeout(deadline); reject(new Error(`Root lane owner exited: ${diagnostics}`)); });
      });
      await expect(withPrivateSettlementStore(parent, { projectRoot: "/project/sub" }, run(`${phase}-live-contender`), async () => {}))
        .rejects.toThrow(`held by running ${childRun.runId}`);
      await withPrivateSettlementStore(parent, { projectRoot: "/unrelated" }, run(`${phase}-concurrent`), async store => {
        store.reject({ outcome: "rejected" }); store.retire({});
      });
      expect(child.kill("SIGKILL")).toBe(true);
      expect(await closed).toMatchObject({ signal: "SIGKILL" });
      const successor = withPrivateSettlementStore(parent, { projectRoot: "/project/sub" }, run(`${phase}-successor`), async store => {
        store.reject({ outcome: "rejected" }); store.retire({});
      });
      if (phase === "accepted") await expect(successor).rejects.toThrow("accepted but not yet applied");
      else await successor;
      return { phase, liveOwnerRefused: true, unrelatedConcurrent: true, ownerSignal: "SIGKILL",
        successorAdmitted: phase === "executing" };
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    }
  });
});

test("per-project lane: fully retired projects retain separate predecessor chains", async () => {
  await fixture("retired", async (_root, parent) => {
    let predecessor: object | undefined;
    for (const [name, projectRoot] of [["first", "/project"], ["other", "/other"], ["next", "/project"]] as const) {
      await withPrivateSettlementStore(parent, { projectRoot }, run(name), async store => {
        const accepted = store.accept({ syntheticFinalHash: stableHash(name) });
        expect(accepted).toMatchObject({
          projectHash: stableHash({ projectRoot }),
          predecessorAcceptanceHash: name === "next" ? stableHash(predecessor!) : null,
        });
        if (name === "first") predecessor = accepted;
        store.application(accepted, { outcome: "applied" }); store.retire({ syntheticRetirement: true });
      });
    }
    return { retiredRuns: 3, projectChains: 2, predecessorChainsSeparate: true };
  });
});

test.each(["settlement_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", `flow_${"a".repeat(32)}.source-snapshot.json`])(
  "per-project lane: refuses old retained authority %s without creating a new journal", async name => {
    await fixture(name, async (root, parent) => {
      await fs.promises.writeFile(path.join(root, name), "retained authority", { mode: 0o600 });
      let admitted = false;
      await expect(withPrivateSettlementStore(parent, { projectRoot: "/new" }, run(name), async () => { admitted = true; }))
        .rejects.toThrow("Older settlement authority");
      expect(admitted).toBe(false);
      expect(await fs.promises.readdir(root)).toEqual([name]);
      expect(await fs.promises.readFile(path.join(root, name), "utf8")).toBe("retained authority");
      return { oldAuthority: name, unchanged: true, newJournalCreated: false };
    });
  },
);
