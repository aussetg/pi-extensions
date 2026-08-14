import fs from "node:fs";
import path from "node:path";
import type {
  WorkflowProposalAuthority,
} from "../proposals/workflow-authority.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";

const HASH = /^sha256:[a-f0-9]{64}$/u;
const BUILTIN_WORKFLOW_ID = /^builtin:[a-z][a-z0-9_-]{0,63}$/u;
const MAXIMUM_AUTHORITY_BYTES = 64 * 1024;
const MAXIMUM_WORKFLOWS = 128;

export interface WorkflowProposalReleaseDefinitionAuthority {
  workflowId: `builtin:${string}`;
  proposalAuthority: Exclude<WorkflowProposalAuthority, "ordinary">;
  sourceHash: string;
  executableSourceHash: string;
  definitionHash: string;
}

export interface WorkflowProposalReleaseAuthority {
  format: "pi-workflow-proposal-release-authority";
  formatVersion: 2;
  workflows: WorkflowProposalReleaseDefinitionAuthority[];
  authorityHash: string;
}

export async function readWorkflowProposalReleaseAuthority(
  releaseRootInput: string,
): Promise<WorkflowProposalReleaseAuthority> {
  const releaseRoot = path.resolve(releaseRootInput);
  const target = path.join(
    releaseRoot,
    "native",
    "proposal-workflows.json",
  );
  const status = await fs.promises.lstat(target);
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.nlink !== 1
    || status.size < 2
    || status.size > MAXIMUM_AUTHORITY_BYTES
  ) {
    throw new Error("Proposal workflow release authority is unsafe");
  }
  const source = await fs.promises.readFile(target, "utf8");
  const authority = normalizeWorkflowProposalReleaseAuthority(
    JSON.parse(source),
  );
  if (`${stableJson(authority)}\n` !== source) {
    throw new Error("Proposal workflow release authority is not canonical");
  }
  return authority;
}

export function normalizeWorkflowProposalReleaseAuthority(
  input: unknown,
): WorkflowProposalReleaseAuthority {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Proposal workflow release authority is invalid");
  }
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).sort().join(",")
      !== "authorityHash,format,formatVersion,workflows"
    || value.format !== "pi-workflow-proposal-release-authority"
    || value.formatVersion !== 2
    || !Array.isArray(value.workflows)
    || value.workflows.length > MAXIMUM_WORKFLOWS
    || typeof value.authorityHash !== "string"
    || !HASH.test(value.authorityHash)
  ) {
    throw new TypeError("Proposal workflow release authority changed shape");
  }
  const workflows = value.workflows.map(normalizeDefinition);
  if (workflows.some((entry, index) =>
    index > 0
    && workflows[index - 1]!.workflowId >= entry.workflowId)) {
    throw new TypeError(
      "Proposal workflow release authority is not uniquely ordered",
    );
  }
  const body = {
    format: value.format,
    formatVersion: value.formatVersion,
    workflows,
  };
  if (stableHash(body) !== value.authorityHash) {
    throw new TypeError("Proposal workflow release authority hash is invalid");
  }
  return structuredClone({
    ...body,
    authorityHash: value.authorityHash,
  }) as WorkflowProposalReleaseAuthority;
}

function normalizeDefinition(
  input: unknown,
): WorkflowProposalReleaseDefinitionAuthority {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Proposal workflow release definition is invalid");
  }
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).sort().join(",")
      !== "definitionHash,executableSourceHash,proposalAuthority,sourceHash,workflowId"
    || typeof value.workflowId !== "string"
    || !BUILTIN_WORKFLOW_ID.test(value.workflowId)
    || (
      value.proposalAuthority !== "workspace"
      && value.proposalAuthority !== "settlement"
    )
    || ![
      value.sourceHash,
      value.executableSourceHash,
      value.definitionHash,
    ].every(item => typeof item === "string" && HASH.test(item))
  ) {
    throw new TypeError(
      "Proposal workflow release definition changed authority",
    );
  }
  return {
    workflowId: value.workflowId as `builtin:${string}`,
    proposalAuthority: value.proposalAuthority,
    sourceHash: value.sourceHash as string,
    executableSourceHash: value.executableSourceHash as string,
    definitionHash: value.definitionHash as string,
  };
}
