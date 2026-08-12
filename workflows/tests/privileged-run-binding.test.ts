import { describe, expect, it } from "vitest";
import {
  workflowPrivilegedBindingReleaseIsAdmitted,
} from "../src/runtime/privileged-run-binding.js";

const OLD_RELEASE = `sha256:${"a".repeat(64)}`;
const ACTIVE_RELEASE = `sha256:${"b".repeat(64)}`;

describe("privileged run binding release roles", () => {
  it("requires the active release for semantic execution", () => {
    expect(workflowPrivilegedBindingReleaseIsAdmitted(
      "semantic",
      ACTIVE_RELEASE,
      ACTIVE_RELEASE,
    )).toBe(true);
    expect(workflowPrivilegedBindingReleaseIsAdmitted(
      "semantic",
      OLD_RELEASE,
      ACTIVE_RELEASE,
    )).toBe(false);
  });

  it("allows a root-bound historical release during terminal cleanup", () => {
    expect(workflowPrivilegedBindingReleaseIsAdmitted(
      "cleanup",
      OLD_RELEASE,
      ACTIVE_RELEASE,
    )).toBe(true);
  });
});
