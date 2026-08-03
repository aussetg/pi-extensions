import { Ajv } from "ajv";
import { describe, expect, it } from "vitest";
import {
  WORKFLOW_DESCRIPTOR_IDENTITY_SCHEMA,
  WORKFLOW_DESCRIPTOR_KINDS,
  WORKFLOW_MODULE,
  WORKFLOW_PRODUCT_KINDS,
  WORKFLOW_REFERENCE_KINDS,
  WORKFLOW_REFERENCE_IDENTITY_SCHEMA,
  WORKFLOW_RESOURCE_KINDS,
  WORKFLOW_RESOURCE_IDENTITY_SCHEMA,
  WORKFLOW_RUNTIME_API_DESCRIPTOR,
  WORKFLOW_RUNTIME_API_HASH,
  WORKFLOW_SOURCE_EXTENSION,
} from "../src/definition/workflow-language.js";
import type {
  WorkflowAgentDescriptor,
} from "../src/definition/workflow-types.js";
import {
  workflowAgentReplayPolicy,
  type WorkflowStaticEffectBinding,
} from "../src/runtime/effect-adapters.js";

describe("workflow public contract", () => {
  it("pins the exact reviewed language identity", () => {
    expect(WORKFLOW_MODULE).toBe("pi/workflows");
    expect(WORKFLOW_SOURCE_EXTENSION).toBe(".flow.ts");
    expect(WORKFLOW_RUNTIME_API_HASH).toBe(
      "sha256:1d4d5bdef7be0b4c4e8d4c3525f3b7bf0fc66a97fe9ea08b216426da7c1048b6",
    );
  });

  it("freezes descriptor, product, reference, and resource authority variants", () => {
    expect(WORKFLOW_DESCRIPTOR_KINDS).toEqual(["agent-task", "command-task"]);
    expect(WORKFLOW_PRODUCT_KINDS).toEqual([
      "artifact",
      "agent-result",
      "command-result",
    ]);
    expect(WORKFLOW_REFERENCE_KINDS).toEqual(["launch-snapshot"]);
    expect(WORKFLOW_RESOURCE_KINDS).toEqual(["measurement-profile"]);
    expect(deeplyFrozen(WORKFLOW_RUNTIME_API_DESCRIPTOR)).toBe(true);
  });

  it("pins strict identity schemas for every private authority family", () => {
    const ajv = new Ajv({ strict: true });
    const descriptor = ajv.compile(WORKFLOW_DESCRIPTOR_IDENTITY_SCHEMA);
    const reference = ajv.compile(WORKFLOW_REFERENCE_IDENTITY_SCHEMA);
    const resource = ajv.compile(WORKFLOW_RESOURCE_IDENTITY_SCHEMA);
    const hash = `sha256:${"a".repeat(64)}`;

    expect(descriptor({
      kind: "agent-task",
      sourceSite: "descriptor-000001",
      definitionHash: hash,
    })).toBe(true);
    expect(descriptor({
      kind: "inline-task",
      sourceSite: "descriptor-000001",
      definitionHash: hash,
    })).toBe(false);

    expect(reference({
      kind: "launch-snapshot",
      authorityId: "launch-000001",
      authorityHash: hash,
    })).toBe(true);
    expect(reference({
      kind: "metric-set",
      authorityId: "launch-000001",
      authorityHash: hash,
    })).toBe(false);

    expect(resource({
      kind: "measurement-profile",
      selector: "project:parser-benchmark",
      snapshotHash: hash,
    })).toBe(true);
    expect(resource({
      kind: "measurement-profile",
      selector: "./arbitrary-command",
      snapshotHash: hash,
    })).toBe(false);
  });

  it("contains only the native-control-flow operation surface", () => {
    const descriptor = WORKFLOW_RUNTIME_API_DESCRIPTOR as Record<string, unknown>;
    expect(descriptor.structuredOperations).toEqual(["parallel", "map"]);
    expect(descriptor.durableOperations).toEqual([
      "agent",
      "command",
      "ask",
    ]);
    expect(descriptor.synchronousOperations).toEqual([]);
  });

  it("never cross-run replays proposal mutation or receiver settlement", () => {
    const descriptor = (
      workspace: WorkflowAgentDescriptor["workspace"],
    ): WorkflowAgentDescriptor => ({
      kind: "agent-task",
      binding: "task",
      identity: {
        kind: "agent-task",
        sourceSite: "descriptor-000001",
        definitionHash: `sha256:${"a".repeat(64)}`,
      },
      profile: "builtin:reviewer",
      output: {},
      workspace,
      network: "none",
      location: { line: 1, column: 1 },
    });
    const binding = (
      selector: string,
    ): WorkflowStaticEffectBinding => ({
      selector,
      authority: {},
      hash: `sha256:${"b".repeat(64)}`,
    });

    expect(workflowAgentReplayPolicy(
      descriptor("proposal"),
      binding("builtin:proposal-producer"),
    )).toBe("never");
    expect(workflowAgentReplayPolicy(
      descriptor("snapshot"),
      binding("builtin:proposal-receiver"),
    )).toBe("never");
    expect(workflowAgentReplayPolicy(
      descriptor("snapshot"),
      binding("builtin:reviewer"),
    )).toBe("immutable");
  });
});

function deeplyFrozen(value: unknown): boolean {
  if (!value || typeof value !== "object") return true;
  if (!Object.isFrozen(value)) return false;
  return Object.values(value).every(deeplyFrozen);
}
