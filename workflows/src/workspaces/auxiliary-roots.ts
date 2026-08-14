import fs from "node:fs";
import path from "node:path";
import {
  isGitAuthorityProposalPath,
  isWorkflowInternalProposalPath,
  assertProposalPath,
} from "../proposals/settlement-contract.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";

export const WORKFLOW_AUXILIARY_ROOTS_FILE =
  ".pi-workflow-auxiliary-roots.json";
export const MAX_WORKFLOW_AUXILIARY_ROOTS = 16;

export interface WorkflowAuxiliaryRootsDeclaration {
  format: "pi-workflow-auxiliary-roots";
  formatVersion: 1;
  roots: Array<{ path: string }>;
  declarationHash: string;
}

export async function readWorkflowAuxiliaryRoots(
  projectRoot: string,
): Promise<WorkflowAuxiliaryRootsDeclaration> {
  const declarationPath = path.join(
    path.resolve(projectRoot),
    WORKFLOW_AUXILIARY_ROOTS_FILE,
  );
  let source: string;
  try {
    const status = await fs.promises.lstat(declarationPath);
    if (
      !status.isFile()
      || status.isSymbolicLink()
      || status.nlink !== 1
      || status.size < 2
      || status.size > 64 * 1024
    ) {
      throw new TypeError("Auxiliary-root declaration is unsafe");
    }
    source = await fs.promises.readFile(declarationPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return createWorkflowAuxiliaryRootsDeclaration([]);
    }
    throw error;
  }
  const declaration = normalizeWorkflowAuxiliaryRootsDeclaration(
    JSON.parse(source),
  );
  if (`${stableJson(declaration)}\n` !== source) {
    throw new TypeError("Auxiliary-root declaration is not canonical");
  }
  return declaration;
}

export function createWorkflowAuxiliaryRootsDeclaration(
  roots: string[],
): WorkflowAuxiliaryRootsDeclaration {
  const canonical = canonicalRoots(roots);
  const body = {
    format: "pi-workflow-auxiliary-roots" as const,
    formatVersion: 1 as const,
    roots: canonical.map(path => ({ path })),
  };
  return {
    ...body,
    declarationHash: stableHash(body),
  };
}

export function normalizeWorkflowAuxiliaryRootsDeclaration(
  input: unknown,
): WorkflowAuxiliaryRootsDeclaration {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Auxiliary-root declaration is invalid");
  }
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).sort().join(",")
      !== "declarationHash,format,formatVersion,roots"
    || value.format !== "pi-workflow-auxiliary-roots"
    || value.formatVersion !== 1
    || typeof value.declarationHash !== "string"
    || !/^sha256:[a-f0-9]{64}$/u.test(value.declarationHash)
    || !Array.isArray(value.roots)
    || value.roots.length > MAX_WORKFLOW_AUXILIARY_ROOTS
  ) {
    throw new TypeError("Auxiliary-root declaration changed shape");
  }
  const roots = value.roots.map(entry => {
    if (
      !entry
      || typeof entry !== "object"
      || Array.isArray(entry)
      || Object.keys(entry).join(",") !== "path"
      || typeof (entry as { path?: unknown }).path !== "string"
    ) {
      throw new TypeError("Auxiliary-root entry changed shape");
    }
    return (entry as { path: string }).path;
  });
  const normalized = createWorkflowAuxiliaryRootsDeclaration(roots);
  if (
    stableJson(normalized.roots) !== stableJson(value.roots)
    || normalized.declarationHash !== value.declarationHash
  ) {
    throw new TypeError("Auxiliary-root declaration is not canonical");
  }
  return normalized;
}

function canonicalRoots(values: string[]): string[] {
  if (
    !Array.isArray(values)
    || values.length > MAX_WORKFLOW_AUXILIARY_ROOTS
  ) {
    throw new TypeError("Auxiliary-root declaration exceeds its limit");
  }
  const roots = values.map(value => {
    assertProposalPath(value, "auxiliary-root path");
    if (
      value === "."
      || isGitAuthorityProposalPath(value)
      || isWorkflowInternalProposalPath(value)
    ) {
      throw new TypeError(`Auxiliary-root path ${value} is protected`);
    }
    return value;
  }).sort(compareUtf8);
  for (let index = 0; index < roots.length; index++) {
    const current = roots[index]!;
    const prior = roots[index - 1];
    if (
      current === prior
      || roots.some((candidate, candidateIndex) =>
        candidateIndex !== index
        && current.startsWith(`${candidate}/`))
    ) {
      throw new TypeError("Auxiliary-root paths overlap");
    }
  }
  return roots;
}

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}
