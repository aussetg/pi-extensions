import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WORKFLOW_RUNTIME_API_HASH } from "../src/definition/workflow-language.js";
import type { SafetyConfiguration } from "../src/runtime/durable-types.js";
import {
  WORKFLOW_SCHEDULE_FORMAT_VERSION,
  WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES,
  WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS,
  WORKFLOW_SCHEDULE_RUNTIME_API_HASH,
  createWorkflowScheduleDefinition,
  type WorkflowScheduleDefinitionBody,
} from "../src/schedules/contracts.js";
import {
  SystemdWorkflowScheduleCalendarInspector,
} from "../src/systemd/schedule-calendar.js";
import {
  WorkflowScheduleUnitManager,
} from "../src/systemd/schedule-units.js";
import { stableHash } from "../src/utils/hashes.js";

const roots: string[] = [];
const scheduleId = "schedule_0123456789abcdef0123456789abcdef" as const;

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root =>
    fs.promises.rm(root, { recursive: true, force: true })));
});

describe("systemd workflow schedule calendar adapter", () => {
  it("normalizes one explicitly-zoned expression into strict UTC preview evidence", async () => {
    const inspector = new SystemdWorkflowScheduleCalendarInspector();
    const inspection = await inspector.inspect({
      onCalendar: "daily UTC",
      timezone: "UTC",
      catchUp: "once",
    }, {
      after: "2026-03-01T00:00:00.000Z",
      limit: 3,
    });
    expect(inspection).toEqual({
      calendar: {
        onCalendar: "*-*-* 00:00:00 UTC",
        timezone: "UTC",
        catchUp: "once",
      },
      nextElapses: [
        "2026-03-02T00:00:00.000Z",
        "2026-03-03T00:00:00.000Z",
        "2026-03-04T00:00:00.000Z",
      ],
    });
    expect(Object.isFrozen(inspection)).toBe(true);
    expect(Object.isFrozen(inspection.nextElapses)).toBe(true);
  });

  it("rejects calendars without future evidence or with obviously excessive cadence", async () => {
    const inspector = new SystemdWorkflowScheduleCalendarInspector();
    await expect(inspector.inspect({
      onCalendar: "2025-01-01 00:00:00 UTC",
      timezone: "UTC",
      catchUp: "none",
    }, {
      after: "2026-03-01T00:00:00.000Z",
      limit: 3,
    })).rejects.toThrow(/no future elapse/iu);
    await expect(inspector.inspect({
      onCalendar: "*-*-* *:*:00 UTC",
      timezone: "UTC",
      catchUp: "once",
    }, {
      after: "2026-03-01T00:00:00.000Z",
      limit: 1,
    })).rejects.toThrow(/less than 15 minutes/iu);
    await expect(inspector.inspect({
      onCalendar: "*-*-* 09:00:00.123456 UTC",
      timezone: "UTC",
      catchUp: "once",
    }, {
      after: "2026-03-01T00:00:00.000Z",
      limit: 1,
    })).rejects.toThrow(/subsecond/iu);
  });

  it("fails closed when systemd calendar evidence is discontinuous", async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "workflow-calendar-adapter-"),
    );
    roots.push(root);
    const analyzer = path.join(root, "systemd-analyze");
    await fs.promises.writeFile(analyzer, `#!/usr/bin/node
process.stdout.write([
  "Normalized form: *-*-* 09:00:00 UTC",
  "    Next elapse: Mon 2026-03-02 09:00:00 UTC",
  "   Iteration #3: Tue 2026-03-03 09:00:00 UTC",
  "",
].join("\\n"));
`, { mode: 0o700 });
    const inspector = new SystemdWorkflowScheduleCalendarInspector({
      systemdAnalyzePath: analyzer,
    });
    await expect(inspector.inspect({
      onCalendar: "*-*-* 09:00:00 UTC",
      timezone: "UTC",
      catchUp: "once",
    }, {
      after: "2026-03-01T00:00:00.000Z",
      limit: 2,
    })).rejects.toThrow(/discontinuous/iu);
  });
});

describe("persistent workflow schedule unit projections", () => {
  it("installs verified exact projections, detects drift, and controls only its timer", async () => {
    const fixture = await unitFixture();
    const installed = await fixture.manager.install(fixture.definition);
    expect(installed).toMatchObject({
      exact: true,
      reconcilerEnabled: true,
      enabled: false,
      active: false,
      serviceFile: "exact",
      reconcileServiceFile: "exact",
      timerFile: "exact",
      service: {
        unitFileState: "static",
      },
      reconciler: {
        unitFileState: "enabled",
      },
      timer: {
        unitFileState: "disabled",
      },
    });
    expect(installed.projection.formatVersion).toBe(3);
    expect(installed.projection.timerContents).toContain(
      `SourcePath=${installed.projection.definitionPath}`,
    );
    expect(installed.projection.timerContents).not.toContain(
      `SourcePath="${installed.projection.definitionPath}"`,
    );
    expect(installed.projection.serviceContents).toContain(
      "ExecStart=",
    );
    expect(installed.projection.serviceContents).toContain(
      "\"schedule_%i\"",
    );
    expect(installed.projection.serviceContents).toContain(
      "ProtectSystem=strict",
    );
    expect(installed.projection.reconcileServiceContents).toContain(
      "Description=Reconcile durable Pi workflow schedules",
    );
    expect(installed.projection.reconcileServiceContents).toContain(
      "WantedBy=default.target",
    );
    expect(installed.projection.timerContents).toContain(
      "OnCalendar=Mon..Fri *-*-* 09:00:00 Europe/Paris",
    );
    expect(installed.projection.timerContents).toContain("Persistent=yes");
    expect(installed.projection.timerContents).toContain(
      "DeferReactivation=yes",
    );
    expect(installed.projection.timerContents).toContain("WakeSystem=no");
    expect(installed.projection.timerContents).not.toContain(
      fixture.definition.name,
    );

    const enabled = await fixture.manager.enable(fixture.definition);
    expect(enabled).toMatchObject({
      exact: true,
      enabled: true,
      active: true,
    });
    await fixture.manager.disable(scheduleId);
    const disabled = await fixture.manager.inspect(fixture.definition);
    expect(disabled).toMatchObject({
      exact: true,
      enabled: false,
      active: false,
    });

    await fs.promises.appendFile(
      installed.projection.timerPath,
      "# local drift\n",
    );
    expect(await fixture.manager.inspect(fixture.definition)).toMatchObject({
      exact: false,
      timerFile: "drifted",
    });
    expect(await fixture.manager.install(fixture.definition)).toMatchObject({
      exact: true,
      timerFile: "exact",
    });

    await fixture.manager.remove(scheduleId);
    await expect(fs.promises.lstat(installed.projection.timerPath))
      .rejects.toMatchObject({ code: "ENOENT" });
    expect((await fs.promises.lstat(installed.projection.servicePath)).isFile())
      .toBe(true);
    const operations = (await fs.promises.readFile(fixture.log, "utf8"))
      .trim()
      .split("\n")
      .map(line => JSON.parse(line) as string[]);
    expect(operations).toContainEqual([
      "--user", "enable", "--now", installed.projection.timerUnit,
    ]);
    expect(operations).toContainEqual([
      "--user", "enable", installed.projection.reconcileServiceUnit,
    ]);
    expect(operations).toContainEqual([
      "--user", "clean", "--what=state", installed.projection.timerUnit,
    ]);
    expect(operations.some(args => args.includes("ssh.service"))).toBe(false);
  }, 30_000);

  it("fails closed on unsafe unit projections and preserves catch-up authority exactly", async () => {
    const fixture = await unitFixture("none");
    const projection = fixture.manager.projection(fixture.definition);
    expect(projection.timerContents).toContain("Persistent=no");
    await fs.promises.mkdir(fixture.unitDirectory, {
      recursive: true,
      mode: 0o700,
    });
    await fs.promises.symlink("/etc/passwd", projection.timerPath);
    await expect(fixture.manager.install(fixture.definition))
      .rejects.toThrow(/unsafe workflow schedule unit projection/iu);
    expect((await fs.promises.lstat(projection.timerPath)).isSymbolicLink())
      .toBe(true);
  }, 30_000);

  it("encodes scalar SourcePath values without treating quotes as path bytes", async () => {
    const fixture = await unitFixture("once", true);
    const projection = fixture.manager.projection(fixture.definition);

    expect(projection.timerContents).toContain(
      `SourcePath=${projection.definitionPath}`,
    );
    expect(projection.timerContents).not.toContain("SourcePath=\"");
    await expect(fixture.manager.install(fixture.definition)).resolves
      .toMatchObject({ exact: true });
  }, 30_000);
});

async function unitFixture(
  catchUp: "once" | "none" = "once",
  specialPath = false,
): Promise<{
  root: string;
  unitDirectory: string;
  log: string;
  manager: WorkflowScheduleUnitManager;
  definition: ReturnType<typeof createWorkflowScheduleDefinition>;
}> {
  const temporary = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "workflow-schedule-systemd-"),
  );
  roots.push(temporary);
  const root = specialPath
    ? path.join(temporary, "unit path % value")
    : temporary;
  if (specialPath) {
    await fs.promises.mkdir(root, { mode: 0o700 });
  }
  const agentDir = path.join(root, "agent");
  const scheduleRoot = path.join(agentDir, "workflow-schedules");
  const unitDirectory = path.join(root, "systemd", "user");
  const worker = path.join(root, "schedule-worker-entry.js");
  const reconciler = path.join(root, "reconcile-entry.js");
  const systemctl = path.join(root, "systemctl");
  const state = path.join(root, "manager-state.json");
  const log = path.join(root, "systemctl.log");
  await Promise.all([
    fs.promises.mkdir(scheduleRoot, { recursive: true, mode: 0o700 }),
    fs.promises.writeFile(worker, "\n", { mode: 0o600 }),
    fs.promises.writeFile(reconciler, "\n", { mode: 0o600 }),
    fs.promises.writeFile(state, JSON.stringify({
      timerEnabled: false,
      timerActive: false,
      reconcilerEnabled: false,
    }), { mode: 0o600 }),
  ]);
  const definition = createWorkflowScheduleDefinition({
    ...definitionBody(root),
    calendar: {
      onCalendar: "Mon..Fri *-*-* 09:00:00 Europe/Paris",
      timezone: "Europe/Paris",
      catchUp,
    },
  });
  const manager = new WorkflowScheduleUnitManager({
    nodePath: process.execPath,
    workerEntryPath: worker,
    reconcileEntryPath: reconciler,
    agentDir,
    scheduleRoot,
    unitDirectory,
    systemctlPath: systemctl,
  });
  const projection = manager.projection(definition);
  await fs.promises.mkdir(path.dirname(projection.definitionPath), {
    recursive: true,
    mode: 0o700,
  });
  await fs.promises.writeFile(
    projection.definitionPath,
    `${JSON.stringify(definition)}\n`,
    { mode: 0o600 },
  );
  await fs.promises.writeFile(
    systemctl,
    fakeSystemctl({
      state,
      log,
      servicePath: projection.servicePath,
      reconcileServicePath: projection.reconcileServicePath,
      timerPath: projection.timerPath,
    }),
    { mode: 0o700 },
  );
  return {
    root,
    unitDirectory,
    log,
    manager,
    definition,
  };
}

function fakeSystemctl(input: {
  state: string;
  log: string;
  servicePath: string;
  reconcileServicePath: string;
  timerPath: string;
}): string {
  return `#!/usr/bin/node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(input.log)}, JSON.stringify(args) + "\\n");
const command = args[1];
const statePath = ${JSON.stringify(input.state)};
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
if (command === "enable") {
  const unit = args.at(-1);
  if (unit.endsWith(".timer")) {
    state.timerEnabled = true;
    state.timerActive = true;
  } else if (unit === "pi-workflow-schedule-reconcile.service") {
    state.reconcilerEnabled = true;
  }
  fs.writeFileSync(statePath, JSON.stringify(state));
} else if (command === "disable") {
  state.timerEnabled = false;
  state.timerActive = false;
  fs.writeFileSync(statePath, JSON.stringify(state));
} else if (command === "show") {
  const unit = args[2];
  const timer = unit.endsWith(".timer");
  const reconciler = unit === "pi-workflow-schedule-reconcile.service";
  process.stdout.write([
    "LoadState=loaded",
    "ActiveState=" + (timer && state.timerActive ? "active" : "inactive"),
    "UnitFileState=" + (timer
      ? (state.timerEnabled ? "enabled" : "disabled")
      : reconciler
        ? (state.reconcilerEnabled ? "enabled" : "disabled")
        : "static"),
    "FragmentPath=" + (timer
      ? ${JSON.stringify(input.timerPath)}
      : reconciler
        ? ${JSON.stringify(input.reconcileServicePath)}
        : ${JSON.stringify(input.servicePath)}),
    "NeedDaemonReload=no",
    "",
  ].join("\\n"));
}
`;
}

function definitionBody(root: string): WorkflowScheduleDefinitionBody {
  const template = {
    workflowId: "builtin:package-audit" as const,
    workflowName: "package-audit",
    sourceHash: hash("1"),
    executableSourceHash: hash("2"),
    definitionHash: hash("3"),
    invocationSnapshotHash: hash("4"),
    inputHash: hash("5"),
    resourcesHash: hash("6"),
    workflowRuntimeApiHash: WORKFLOW_RUNTIME_API_HASH,
    routeSnapshotHash: hash("8"),
    staticResourcesHash: hash("9"),
  };
  return {
    formatVersion: WORKFLOW_SCHEDULE_FORMAT_VERSION,
    scheduleRuntimeApiHash: WORKFLOW_SCHEDULE_RUNTIME_API_HASH,
    scheduleId,
    name: "daily-audit",
    createdAt: "2026-03-10T12:00:00.000Z",
    creator: { authority: "user", actor: "uid:1000" },
    template: { ...template, templateHash: stableHash(template) },
    project: {
      root,
      cwd: ".",
      device: "42",
      inode: "256",
      projectTrusted: true,
    },
    calendar: {
      onCalendar: "Mon..Fri *-*-* 09:00:00 Europe/Paris",
      timezone: "Europe/Paris",
      catchUp: "once",
    },
    execution: {
      overlap: "skip",
      minimumSpacingMs: WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS,
      maximumConsecutiveFailures:
        WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES,
      lease: {
        maximumRuns: 30,
        validUntil: "2026-04-10T12:00:00.000Z",
      },
    },
    safety: safety(),
  };
}

function safety(): SafetyConfiguration {
  return {
    concurrency: 2,
    maximumAgentLaunches: 8,
    memoryBytes: 4 * 1024 ** 3,
    tasks: 512,
    cpuQuotaPercent: 400,
    cpuWeight: 100,
    outputBytes: 16 * 1024 * 1024,
    commandTimeoutMs: 60_000,
  };
}

function hash(scalar: string): string {
  return `sha256:${scalar.repeat(64)}`;
}
