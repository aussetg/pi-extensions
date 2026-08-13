import { describe, expect, it } from "vitest";
import {
  assertCommandProfileSnapshot,
} from "../src/commands/profiles.js";
import {
  measurementCommandProfile,
} from "../src/measurements/environment.js";
import type {
  MeasurementProfileSnapshot,
} from "../src/measurements/profiles.js";

describe("measurement command profile", () => {
  it("uses a valid synthetic path for project evaluators", () => {
    const profile: MeasurementProfileSnapshot = {
      name: "workflow-live",
      description: "Fixture",
      argv: ["/usr/bin/true"],
      timeoutMs: 1_000,
      outputs: {
        correctness: {
          extract: { kind: "protocol" },
        },
      },
      id: "project:workflow-live",
      namespace: "project",
      path: "/project/.pi/measurements/workflow-live.json",
      hash: "sha256:fixture",
    };

    const command = measurementCommandProfile(profile);

    expect(command.path)
      .toBe("<builtin:measurement:project:workflow-live>");
    expect(() => assertCommandProfileSnapshot(command)).not.toThrow();
  });
});
