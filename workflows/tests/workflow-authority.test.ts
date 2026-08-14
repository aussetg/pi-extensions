import { describe, expect, it } from "vitest";
import {
  workflowProposalAuthority,
  workflowSettlesProposal,
  workflowUsesPrivilegedWorkspace,
} from "../src/proposals/workflow-authority.js";

describe("workflow proposal authority", () => {
  it("derives authority from reviewed capabilities, not workflow identity", () => {
    expect(workflowProposalAuthority([])).toBe("ordinary");
    expect(workflowProposalAuthority(["host-command"])).toBe("ordinary");
    expect(workflowProposalAuthority(["read-project"])).toBe("workspace");
    expect(workflowProposalAuthority([
      "read-project",
      "proposal-write",
    ])).toBe("settlement");
  });

  it("admits any reviewed namespace with the same semantic authority", () => {
    for (const _workflowId of [
      "builtin:coding",
      "user:personal-coding",
      "project:local-coding",
    ]) {
      expect(workflowUsesPrivilegedWorkspace([
        "read-project",
        "proposal-write",
      ])).toBe(true);
      expect(workflowSettlesProposal([
        "read-project",
        "proposal-write",
      ])).toBe(true);
    }
  });

  it("gives read agents workspace authority without settlement authority", () => {
    expect(workflowUsesPrivilegedWorkspace(["read-project"])).toBe(true);
    expect(workflowSettlesProposal(["read-project"])).toBe(false);
  });
});
