import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HostWorkflowScheduleDoctorProbe,
  createWorkflowScheduleDoctorReport,
  doctorCheck,
} from "../src/schedules/doctor.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root =>
    fs.promises.rm(root, { recursive: true, force: true })));
});

describe("workflow schedule doctor", () => {
  it("inspects the user manager, linger, project, and deduplicated storage", async () => {
    const fixture = await hostFixture();
    const run = vi.fn(async (executable: string) => ({
      code: 0,
      signal: null,
      stdout: executable.endsWith("systemctl") ? "running\n" : "yes\n",
      stderr: "",
    }));
    const probe = new HostWorkflowScheduleDoctorProbe({
      agentDir: fixture.agent,
      systemctlPath: "/usr/bin/systemctl",
      loginctlPath: "/usr/bin/loginctl",
      uid: 1000,
      environment: {},
      run,
      filesystem: async () => ({
        device: "same-device",
        totalBytes: 100n * 1024n ** 3n,
        availableBytes: 50n * 1024n ** 3n,
      }),
    });

    const checks = await probe.inspect(fixture.project);

    expect(checks).toEqual([
      {
        id: "project",
        status: "ok",
        summary: "Current project root is canonical and readable",
      },
      {
        id: "systemd-user-manager",
        status: "ok",
        summary: "systemd user manager is running",
      },
      {
        id: "linger",
        status: "ok",
        summary:
          "User lingering is enabled; timers may run while logged out",
      },
      {
        id: "manager-credentials",
        status: "ok",
        summary:
          "No process-only workflow credentials require user-manager synchronization",
      },
      {
        id: "disk-agent",
        status: "ok",
        summary: "workflow storage has 50.0 GiB available (50%)",
      },
    ]);
    expect(run).toHaveBeenCalledWith(
      "/usr/bin/systemctl",
      ["--user", "is-system-running"],
      5_000,
    );
    expect(run).toHaveBeenCalledWith(
      "/usr/bin/loginctl",
      ["show-user", "1000", "--property=Linger", "--value"],
      5_000,
    );
    expect(Object.isFrozen(checks)).toBe(true);
  });

  it("reports unavailable management and low filesystems without exposing process output", async () => {
    const fixture = await hostFixture();
    const probe = new HostWorkflowScheduleDoctorProbe({
      agentDir: fixture.agent,
      uid: 1000,
      environment: { OPENAI_API_KEY: "supersecret" },
      run: async executable => executable.endsWith("systemctl")
        ? {
            code: 1,
            signal: null,
            stdout: "offline\n",
            stderr: "secret manager detail",
          }
        : {
            code: 0,
            signal: null,
            stdout: "no\n",
            stderr: "",
          },
      filesystem: async target => target === fixture.agent
        ? {
            device: "agent-device",
            totalBytes: 100n * 1024n ** 3n,
            availableBytes: 100n * 1024n ** 2n,
          }
        : {
            device: "project-device",
            totalBytes: 100n * 1024n ** 3n,
            availableBytes: 1024n * 1024n ** 2n,
          },
    });

    const checks = await probe.inspect(fixture.project);

    expect(checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "systemd-user-manager",
        status: "error",
        summary: "systemd user manager is unavailable",
      }),
      expect.objectContaining({
        id: "linger",
        status: "warning",
      }),
      expect.objectContaining({
        id: "manager-credentials",
        status: "error",
      }),
      expect.objectContaining({
        id: "disk-agent",
        status: "error",
      }),
      expect.objectContaining({
        id: "disk-project",
        status: "warning",
      }),
    ]));
    expect(JSON.stringify(checks)).not.toContain("secret manager detail");
    expect(JSON.stringify(checks)).not.toContain("supersecret");
  });

  it("builds a bounded aggregate status from immutable checks", () => {
    const report = createWorkflowScheduleDoctorReport({
      generatedAt: "2027-01-01T00:00:00.000Z",
      projectRoot: "/project",
      host: [
        doctorCheck("manager", "ok", "Manager ready"),
        doctorCheck("linger", "warning", "Linger disabled"),
      ],
      schedules: [{
        scheduleId:
          "schedule_0123456789abcdef0123456789abcdef",
        name: "nightly",
        stateStatus: "enabled",
        checks: [
          doctorCheck("timer", "error", "Timer drifted"),
        ],
      }],
    });

    expect(report).toMatchObject({
      status: "error",
      counts: { ok: 1, warning: 1, error: 1 },
    });
    expect(Object.isFrozen(report)).toBe(true);
    expect(Object.isFrozen(report.schedules[0]!.checks)).toBe(true);
  });
});

async function hostFixture(): Promise<{
  agent: string;
  project: string;
}> {
  const root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "workflow-schedule-doctor-"),
  );
  roots.push(root);
  const agent = path.join(root, "agent");
  const project = path.join(root, "project");
  await Promise.all([
    fs.promises.mkdir(agent),
    fs.promises.mkdir(project),
  ]);
  return { agent, project };
}
