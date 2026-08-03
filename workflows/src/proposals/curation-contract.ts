import {
  canonicalJsonValue,
  deepFreezeJson,
  scalarLength,
} from "../definition/canonical-json.js";
import type { JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  PROPOSAL_HANDOFF_LIMITS,
  PROPOSAL_HANDOFF_POLICY_HASH,
  assertProposalPath,
} from "./handoff-contract.js";
import { assertAgentToolCallId } from "../agents/tool-call-id.js";

export const PROPOSAL_CURATION_FORMAT_VERSION = 1 as const;

export const PROPOSAL_CURATION_TOOL_NAMES = Object.freeze([
  "changes.list",
  "changes.stat",
  "changes.read",
  "changes.diff",
  "changes.promote",
  "changes.publish_artifact",
  "changes.discard",
  "changes.defer",
] as const);

export type ProposalCurationToolName =
  (typeof PROPOSAL_CURATION_TOOL_NAMES)[number];

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/+~-]{0,255}$/u;

export const PROPOSAL_CURATION_MODEL_TOOL_BY_OPERATION = Object.freeze({
  "producer.handoff": "producer_handoff",
  "changes.list": "changes_list",
  "changes.stat": "changes_stat",
  "changes.read": "changes_read",
  "changes.diff": "changes_diff",
  "changes.promote": "changes_promote",
  "changes.publish_artifact": "changes_publish_artifact",
  "changes.discard": "changes_discard",
  "changes.defer": "changes_defer",
  "clarification.request": "clarification_request",
  "clarification.answer": "clarification_answer",
  "changes.finalize": "changes_finalize",
} as const);

export const PROPOSAL_CURATION_MODEL_TOOL_NAMES = Object.freeze(
  Object.values(PROPOSAL_CURATION_MODEL_TOOL_BY_OPERATION),
);

export const PROPOSAL_CURATION_CLASSIFICATIONS = Object.freeze([
  "mentioned",
  "unmentioned",
  "protected",
  "undecided",
  "promote",
  "publish-artifact",
  "discard",
  "defer",
] as const);

export type ProposalCurationClassification =
  (typeof PROPOSAL_CURATION_CLASSIFICATIONS)[number];

export const PROPOSAL_CURATION_LIMITS = deepFreezeJson({
  inventoryPageEntries: 256,
  expandedChangesPerDecision: 256,
  toolReceiptsPerRevision: 2_048,
  toolRequestBytes: 64 * 1024,
  toolResponseBytes: 512 * 1024,
  reasonScalars: 4_096,
  readBytesDefault: 32 * 1024,
  readBytesMaximum: PROPOSAL_HANDOFF_LIMITS.read.maximumBytesPerCall,
  diffBytesDefault: 48 * 1024,
  diffBytesMaximum: 256 * 1024,
  diffFilesPerCall: 32,
  replayMessages: 64,
  replayBytes: 128 * 1024,
  promptReplayBytes: 48 * 1024,
  summaryTopPrefixes: 16,
  cursorBytes: 4_096,
  modelListEntries: 8,
  modelReadBytes: 32 * 1024,
  modelDiffBytes: 32 * 1024,
  modelDiffFiles: 8,
  modelOutputBytes: 50 * 1024,
} as unknown as JsonValue) as unknown as {
  readonly inventoryPageEntries: 256;
  readonly expandedChangesPerDecision: 256;
  readonly toolReceiptsPerRevision: 2_048;
  readonly toolRequestBytes: number;
  readonly toolResponseBytes: number;
  readonly reasonScalars: 4_096;
  readonly readBytesDefault: number;
  readonly readBytesMaximum: number;
  readonly diffBytesDefault: number;
  readonly diffBytesMaximum: number;
  readonly diffFilesPerCall: 32;
  readonly replayMessages: 64;
  readonly replayBytes: number;
  readonly promptReplayBytes: number;
  readonly summaryTopPrefixes: 16;
  readonly cursorBytes: 4_096;
  readonly modelListEntries: 8;
  readonly modelReadBytes: number;
  readonly modelDiffBytes: number;
  readonly modelDiffFiles: 8;
  readonly modelOutputBytes: number;
};

export const PROPOSAL_CURATION_POLICY = deepFreezeJson({
  format: "pi-workflow-proposal-curation-policy",
  formatVersion: PROPOSAL_CURATION_FORMAT_VERSION,
  handoffPolicyHash: PROPOSAL_HANDOFF_POLICY_HASH,
  productionAdmission: false,
  authority: {
    contentsAndNamesAreUntrustedData: true,
    decisionsRequireTypedTools: true,
    toolsMutateSemanticRecordsOnly: true,
    protectedChangesAreMechanical: true,
    proposalAndSourceRemainImmutable: true,
  },
  durability: {
    producerIntentBeforeDelivery: true,
    clarificationBeforeDelivery: true,
    toolCallsAppendOnly: true,
    exactRequestReplay: true,
    finalSelectionUsesHandoffReducer: true,
  },
  inventory: {
    cursorsBindInventoryAndFilter: true,
    cursorsBindCurationHead: true,
    prefixDecisionsExpandToExactChangeIds: true,
    completeCoverageBeforeFinalization: true,
    initialPromptContainsCompletePathList: false,
    initialPromptContainsFileContents: false,
  },
  tools: PROPOSAL_CURATION_MODEL_TOOL_BY_OPERATION,
  toolContracts: {
    listFilters: ["cursor", "prefix", "operation", "classification", "limit"],
    statAuthority: "change-id",
    readSides: ["before", "after"],
    readEncodings: ["auto", "utf8", "base64"],
    decisionScopes: ["exact", "prefix"],
    decisionActions: [
      "promote", "publish-artifact", "discard", "defer",
    ],
    artifactMediaTypes: [
      "text/plain; charset=utf-8",
      "application/json",
      "application/octet-stream",
    ],
    clarification: "committed-message-before-delivery",
    finalization: "complete-selection-through-handoff-reducer",
  },
  classifications: PROPOSAL_CURATION_CLASSIFICATIONS,
  limits: PROPOSAL_CURATION_LIMITS,
} as unknown as JsonValue);

export const PROPOSAL_CURATION_POLICY_HASH =
  stableHash(PROPOSAL_CURATION_POLICY);

export interface ProposalCurationBinding {
  format: "pi-workflow-proposal-curation-binding";
  formatVersion: typeof PROPOSAL_CURATION_FORMAT_VERSION;
  transitionId: string;
  proposalObjectId: string;
  inventoryHash: string;
  protectedSetHash: string;
  receiverSessionId: string;
  targetSelectionRevision: number;
  parentSelectionId: string | null;
  handoffPolicyHash: string;
  curationPolicyHash: string;
  bindingHash: string;
}

export type ProposalCurationDecision =
  | {
      format: "pi-workflow-proposal-curation-decision";
      formatVersion: typeof PROPOSAL_CURATION_FORMAT_VERSION;
      transitionId: string;
      inventoryHash: string;
      protectedSetHash: string;
      targetSelectionRevision: number;
      receiverSessionId: string;
      toolCallId: string;
      kind: "project";
      action: "promote" | "discard" | "defer";
      scope: "exact" | "prefix";
      path: string;
      changeIds: string[];
      reason: string;
      artifact: null;
      priorDecisionIds: string[];
      decisionId: string;
      decisionHash: string;
    }
  | {
      format: "pi-workflow-proposal-curation-decision";
      formatVersion: typeof PROPOSAL_CURATION_FORMAT_VERSION;
      transitionId: string;
      inventoryHash: string;
      protectedSetHash: string;
      targetSelectionRevision: number;
      receiverSessionId: string;
      toolCallId: string;
      kind: "artifact";
      action: "publish-artifact";
      scope: "exact" | "prefix";
      path: string;
      changeIds: string[];
      reason: string;
      artifact: {
        name: string;
        mediaType:
          | "text/plain; charset=utf-8"
          | "application/json"
          | "application/octet-stream";
      };
      priorDecisionIds: string[];
      decisionId: string;
      decisionHash: string;
    };

export interface ProposalCurationToolReceipt {
  format: "pi-workflow-proposal-curation-tool-receipt";
  formatVersion: typeof PROPOSAL_CURATION_FORMAT_VERSION;
  transitionId: string;
  inventoryHash: string;
  protectedSetHash: string;
  targetSelectionRevision: number;
  parentSelectionId: string | null;
  bindingHash: string;
  sequence: number;
  toolCallId: string;
  actorRole: "receiver";
  actorSessionId: string;
  actorTurnId: string;
  toolName: ProposalCurationToolName;
  request: JsonValue;
  requestHash: string;
  response: JsonValue;
  responseHash: string;
  decisions: ProposalCurationDecision[];
  recordedAt: string;
  curationPolicyHash: string;
  receiptHash: string;
}

export type AppendProposalCurationToolReceiptInput = Omit<
  ProposalCurationToolReceipt,
  | "format"
  | "formatVersion"
  | "sequence"
  | "requestHash"
  | "responseHash"
  | "curationPolicyHash"
  | "receiptHash"
>;

const HASH = /^sha256:[a-f0-9]{64}$/u;
const TRANSITION_ID = /^transition_[a-f0-9]{32}$/u;
const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;
const SELECTION_ID = /^selection_[a-f0-9]{32}$/u;
const CHANGE_ID = /^change_[a-f0-9]{32}$/u;
const DECISION_ID = /^curation_decision_[a-f0-9]{32}$/u;
const ARTIFACT_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/u;

export function createProposalCurationBinding(input: {
  transitionId: string;
  proposalObjectId: string;
  inventoryHash: string;
  protectedSetHash: string;
  receiverSessionId: string;
  targetSelectionRevision: number;
  parentSelectionId: string | null;
}): ProposalCurationBinding {
  const body = {
    format: "pi-workflow-proposal-curation-binding" as const,
    formatVersion: PROPOSAL_CURATION_FORMAT_VERSION,
    transitionId: input.transitionId,
    proposalObjectId: input.proposalObjectId,
    inventoryHash: input.inventoryHash,
    protectedSetHash: input.protectedSetHash,
    receiverSessionId: input.receiverSessionId,
    targetSelectionRevision: input.targetSelectionRevision,
    parentSelectionId: input.parentSelectionId,
    handoffPolicyHash: PROPOSAL_HANDOFF_POLICY_HASH,
    curationPolicyHash: PROPOSAL_CURATION_POLICY_HASH,
  };
  return normalizeProposalCurationBinding({
    ...body,
    bindingHash: stableHash({
      format: "pi-workflow-proposal-curation-binding-hash",
      value: body,
    }),
  });
}

export function normalizeProposalCurationBinding(
  input: unknown,
): ProposalCurationBinding {
  const value = record(input, "proposal curation binding");
  exactKeys(value, [
    "format",
    "formatVersion",
    "transitionId",
    "proposalObjectId",
    "inventoryHash",
    "protectedSetHash",
    "receiverSessionId",
    "targetSelectionRevision",
    "parentSelectionId",
    "handoffPolicyHash",
    "curationPolicyHash",
    "bindingHash",
  ], "proposal curation binding");
  if (
    value.format !== "pi-workflow-proposal-curation-binding"
    || value.formatVersion !== PROPOSAL_CURATION_FORMAT_VERSION
  ) {
    throw new TypeError("Proposal curation binding uses another format");
  }
  pattern(value.transitionId, TRANSITION_ID, "curation transition id");
  pattern(value.proposalObjectId, OBJECT_ID, "curation proposal object id");
  hash(value.inventoryHash, "curation inventory hash");
  hash(value.protectedSetHash, "curation protected-set hash");
  safeId(value.receiverSessionId, "curation receiver session");
  positive(value.targetSelectionRevision, "curation selection revision");
  if (value.targetSelectionRevision === 1) {
    if (value.parentSelectionId !== null) {
      throw new TypeError("Initial curation binding cannot have a parent");
    }
  } else {
    pattern(value.parentSelectionId, SELECTION_ID, "curation parent selection");
  }
  if (
    value.handoffPolicyHash !== PROPOSAL_HANDOFF_POLICY_HASH
    || value.curationPolicyHash !== PROPOSAL_CURATION_POLICY_HASH
  ) {
    throw new TypeError("Proposal curation binding uses another policy");
  }
  hash(value.bindingHash, "curation binding hash");
  const { bindingHash: _bindingHash, ...body } = value;
  if (
    value.bindingHash !== stableHash({
      format: "pi-workflow-proposal-curation-binding-hash",
      value: body,
    })
  ) {
    throw new TypeError("Proposal curation binding hash changed");
  }
  return freeze(value) as unknown as ProposalCurationBinding;
}

export function createProposalCurationDecision(input: {
  binding: ProposalCurationBinding;
  toolCallId: string;
  kind: "project" | "artifact";
  action: "promote" | "publish-artifact" | "discard" | "defer";
  scope: "exact" | "prefix";
  path: string;
  changeIds: string[];
  reason: string;
  artifact?: {
    name: string;
    mediaType:
      | "text/plain; charset=utf-8"
      | "application/json"
      | "application/octet-stream";
  };
  priorDecisionIds?: string[];
}): ProposalCurationDecision {
  const binding = normalizeProposalCurationBinding(input.binding);
  const body = {
    format: "pi-workflow-proposal-curation-decision" as const,
    formatVersion: PROPOSAL_CURATION_FORMAT_VERSION,
    transitionId: binding.transitionId,
    inventoryHash: binding.inventoryHash,
    protectedSetHash: binding.protectedSetHash,
    targetSelectionRevision: binding.targetSelectionRevision,
    receiverSessionId: binding.receiverSessionId,
    toolCallId: input.toolCallId,
    kind: input.kind,
    action: input.action,
    scope: input.scope,
    path: input.path,
    changeIds: sortedIds(input.changeIds, CHANGE_ID, "curation change ids"),
    reason: input.reason,
    artifact: input.artifact ?? null,
    priorDecisionIds: sortedIds(
      input.priorDecisionIds ?? [],
      DECISION_ID,
      "prior curation decision ids",
    ),
  };
  const decisionHash = stableHash({
    format: "pi-workflow-proposal-curation-decision-hash",
    value: body,
  });
  return normalizeProposalCurationDecision({
    ...body,
    decisionId: `curation_decision_${decisionHash.slice(7, 39)}`,
    decisionHash,
  }, binding);
}

export function normalizeProposalCurationDecision(
  input: unknown,
  bindingInput?: ProposalCurationBinding,
): ProposalCurationDecision {
  const value = record(input, "proposal curation decision");
  exactKeys(value, [
    "format",
    "formatVersion",
    "transitionId",
    "inventoryHash",
    "protectedSetHash",
    "targetSelectionRevision",
    "receiverSessionId",
    "toolCallId",
    "kind",
    "action",
    "scope",
    "path",
    "changeIds",
    "reason",
    "artifact",
    "priorDecisionIds",
    "decisionId",
    "decisionHash",
  ], "proposal curation decision");
  if (
    value.format !== "pi-workflow-proposal-curation-decision"
    || value.formatVersion !== PROPOSAL_CURATION_FORMAT_VERSION
  ) {
    throw new TypeError("Proposal curation decision uses another format");
  }
  pattern(value.transitionId, TRANSITION_ID, "curation transition id");
  hash(value.inventoryHash, "curation inventory hash");
  hash(value.protectedSetHash, "curation protected-set hash");
  positive(value.targetSelectionRevision, "curation selection revision");
  safeId(value.receiverSessionId, "curation receiver session");
  assertAgentToolCallId(value.toolCallId, "curation tool call id");
  if (value.scope !== "exact" && value.scope !== "prefix") {
    throw new TypeError("Proposal curation decision scope is invalid");
  }
  assertProposalPath(value.path, "proposal curation decision path");
  const changeIds = sortedIds(
    value.changeIds,
    CHANGE_ID,
    "curation change ids",
  );
  if (
    changeIds.length < 1
    || changeIds.length > PROPOSAL_CURATION_LIMITS.expandedChangesPerDecision
    || stableJson(changeIds) !== stableJson(value.changeIds)
  ) {
    throw new TypeError("Proposal curation decision expansion is invalid");
  }
  if (
    value.scope === "exact"
    && changeIds.length !== 1
  ) {
    throw new TypeError("Exact proposal curation decision must cover one change");
  }
  text(value.reason, "proposal curation reason", PROPOSAL_CURATION_LIMITS.reasonScalars);
  if (value.kind === "project") {
    if (
      !["promote", "discard", "defer"].includes(String(value.action))
      || value.artifact !== null
    ) {
      throw new TypeError("Proposal project curation decision is invalid");
    }
  } else if (value.kind === "artifact") {
    if (value.action !== "publish-artifact") {
      throw new TypeError("Proposal artifact curation action is invalid");
    }
    const artifact = record(value.artifact, "proposal artifact decision");
    exactKeys(artifact, ["name", "mediaType"], "proposal artifact decision");
    pattern(artifact.name, ARTIFACT_NAME, "proposal artifact name");
    if (![
      "text/plain; charset=utf-8",
      "application/json",
      "application/octet-stream",
    ].includes(String(artifact.mediaType))) {
      throw new TypeError("Proposal artifact media type is invalid");
    }
  } else {
    throw new TypeError("Proposal curation decision kind is invalid");
  }
  const prior = sortedIds(
    value.priorDecisionIds,
    DECISION_ID,
    "prior curation decision ids",
  );
  if (stableJson(prior) !== stableJson(value.priorDecisionIds)) {
    throw new TypeError("Prior curation decisions are not canonical");
  }
  pattern(value.decisionId, DECISION_ID, "curation decision id");
  hash(value.decisionHash, "curation decision hash");
  const { decisionId: _decisionId, decisionHash: _decisionHash, ...body } = value;
  const expectedHash = stableHash({
    format: "pi-workflow-proposal-curation-decision-hash",
    value: body,
  });
  if (
    value.decisionHash !== expectedHash
    || value.decisionId !== `curation_decision_${expectedHash.slice(7, 39)}`
  ) {
    throw new TypeError("Proposal curation decision hash changed");
  }
  if (bindingInput) {
    const binding = normalizeProposalCurationBinding(bindingInput);
    if (
      value.transitionId !== binding.transitionId
      || value.inventoryHash !== binding.inventoryHash
      || value.protectedSetHash !== binding.protectedSetHash
      || value.targetSelectionRevision !== binding.targetSelectionRevision
      || value.receiverSessionId !== binding.receiverSessionId
    ) {
      throw new TypeError("Proposal curation decision changed binding");
    }
  }
  return freeze(value) as unknown as ProposalCurationDecision;
}

export function createProposalCurationToolReceipt(
  input: AppendProposalCurationToolReceiptInput & { sequence: number },
): ProposalCurationToolReceipt {
  const request = boundedJson(
    input.request,
    PROPOSAL_CURATION_LIMITS.toolRequestBytes,
    "proposal curation tool request",
  );
  const response = boundedJson(
    input.response,
    PROPOSAL_CURATION_LIMITS.toolResponseBytes,
    "proposal curation tool response",
  );
  const body = {
    format: "pi-workflow-proposal-curation-tool-receipt" as const,
    formatVersion: PROPOSAL_CURATION_FORMAT_VERSION,
    transitionId: input.transitionId,
    inventoryHash: input.inventoryHash,
    protectedSetHash: input.protectedSetHash,
    targetSelectionRevision: input.targetSelectionRevision,
    parentSelectionId: input.parentSelectionId,
    bindingHash: input.bindingHash,
    sequence: input.sequence,
    toolCallId: input.toolCallId,
    actorRole: input.actorRole,
    actorSessionId: input.actorSessionId,
    actorTurnId: input.actorTurnId,
    toolName: input.toolName,
    request,
    requestHash: proposalCurationToolRequestHash({
      bindingHash: input.bindingHash,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      request,
    }),
    response,
    responseHash: stableHash({
      format: "pi-workflow-proposal-curation-tool-response",
      response,
    }),
    decisions: input.decisions.map(decision =>
      normalizeProposalCurationDecision(decision)),
    recordedAt: input.recordedAt,
    curationPolicyHash: PROPOSAL_CURATION_POLICY_HASH,
  };
  return normalizeProposalCurationToolReceipt({
    ...body,
    receiptHash: stableHash({
      format: "pi-workflow-proposal-curation-tool-receipt-hash",
      value: body,
    }),
  });
}

export function proposalCurationToolRequestHash(input: {
  bindingHash: string;
  toolCallId: string;
  toolName: ProposalCurationToolName;
  request: JsonValue;
}): string {
  hash(input.bindingHash, "curation binding hash");
  assertAgentToolCallId(input.toolCallId, "curation tool call id");
  if (!PROPOSAL_CURATION_TOOL_NAMES.includes(input.toolName)) {
    throw new TypeError("Proposal curation tool name is invalid");
  }
  const request = boundedJson(
    input.request,
    PROPOSAL_CURATION_LIMITS.toolRequestBytes,
    "proposal curation tool request",
  );
  return stableHash({
    format: "pi-workflow-proposal-curation-tool-request",
    bindingHash: input.bindingHash,
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    request,
  });
}

export function normalizeProposalCurationToolReceipt(
  input: unknown,
  bindingInput?: ProposalCurationBinding,
): ProposalCurationToolReceipt {
  const value = record(input, "proposal curation tool receipt");
  exactKeys(value, [
    "format",
    "formatVersion",
    "transitionId",
    "inventoryHash",
    "protectedSetHash",
    "targetSelectionRevision",
    "parentSelectionId",
    "bindingHash",
    "sequence",
    "toolCallId",
    "actorRole",
    "actorSessionId",
    "actorTurnId",
    "toolName",
    "request",
    "requestHash",
    "response",
    "responseHash",
    "decisions",
    "recordedAt",
    "curationPolicyHash",
    "receiptHash",
  ], "proposal curation tool receipt");
  if (
    value.format !== "pi-workflow-proposal-curation-tool-receipt"
    || value.formatVersion !== PROPOSAL_CURATION_FORMAT_VERSION
  ) {
    throw new TypeError("Proposal curation tool receipt uses another format");
  }
  pattern(value.transitionId, TRANSITION_ID, "curation transition id");
  hash(value.inventoryHash, "curation inventory hash");
  hash(value.protectedSetHash, "curation protected-set hash");
  positive(value.targetSelectionRevision, "curation selection revision");
  if (value.targetSelectionRevision === 1) {
    if (value.parentSelectionId !== null) {
      throw new TypeError("Initial curation receipt cannot have a parent");
    }
  } else {
    pattern(value.parentSelectionId, SELECTION_ID, "curation parent selection");
  }
  hash(value.bindingHash, "curation binding hash");
  nonnegative(value.sequence, "curation tool sequence");
  assertAgentToolCallId(value.toolCallId, "curation tool call id");
  if (value.actorRole !== "receiver") {
    throw new TypeError("Proposal curation tool actor is invalid");
  }
  safeId(value.actorSessionId, "curation actor session");
  safeId(value.actorTurnId, "curation actor turn");
  if (!PROPOSAL_CURATION_TOOL_NAMES.includes(
    value.toolName as ProposalCurationToolName,
  )) {
    throw new TypeError("Proposal curation tool name is invalid");
  }
  const request = boundedJson(
    value.request,
    PROPOSAL_CURATION_LIMITS.toolRequestBytes,
    "proposal curation tool request",
  );
  const response = boundedJson(
    value.response,
    PROPOSAL_CURATION_LIMITS.toolResponseBytes,
    "proposal curation tool response",
  );
  hash(value.requestHash, "curation request hash");
  hash(value.responseHash, "curation response hash");
  if (
    value.requestHash !== proposalCurationToolRequestHash({
      bindingHash: value.bindingHash as string,
      toolCallId: value.toolCallId as string,
      toolName: value.toolName as ProposalCurationToolName,
      request,
    })
    || value.responseHash !== stableHash({
      format: "pi-workflow-proposal-curation-tool-response",
      response,
    })
  ) {
    throw new TypeError("Proposal curation tool request or response hash changed");
  }
  if (!Array.isArray(value.decisions) || value.decisions.length > 1) {
    throw new TypeError("Proposal curation tool receipt decision count is invalid");
  }
  const binding = bindingInput
    ? normalizeProposalCurationBinding(bindingInput)
    : undefined;
  const decisions = value.decisions.map(decision =>
    normalizeProposalCurationDecision(decision, binding));
  const decisionTool = [
    "changes.promote",
    "changes.publish_artifact",
    "changes.discard",
    "changes.defer",
  ].includes(String(value.toolName));
  if (decisionTool !== (decisions.length === 1)) {
    throw new TypeError("Proposal curation tool decision binding is invalid");
  }
  isoTime(value.recordedAt, "curation tool time");
  if (value.curationPolicyHash !== PROPOSAL_CURATION_POLICY_HASH) {
    throw new TypeError("Proposal curation tool receipt uses another policy");
  }
  hash(value.receiptHash, "curation receipt hash");
  const { receiptHash: _receiptHash, ...body } = value;
  if (
    value.receiptHash !== stableHash({
      format: "pi-workflow-proposal-curation-tool-receipt-hash",
      value: body,
    })
  ) {
    throw new TypeError("Proposal curation tool receipt hash changed");
  }
  if (binding && (
    value.transitionId !== binding.transitionId
    || value.inventoryHash !== binding.inventoryHash
    || value.protectedSetHash !== binding.protectedSetHash
    || value.targetSelectionRevision !== binding.targetSelectionRevision
    || value.parentSelectionId !== binding.parentSelectionId
    || value.bindingHash !== binding.bindingHash
    || value.actorSessionId !== binding.receiverSessionId
  )) {
    throw new TypeError("Proposal curation tool receipt changed binding");
  }
  return freeze(value) as unknown as ProposalCurationToolReceipt;
}

function boundedJson(
  input: unknown,
  maximumBytes: number,
  label: string,
): JsonValue {
  try {
    return canonicalJsonValue(input, {
      maxBytes: maximumBytes,
      maxDepth: 16,
      maxNodes: 100_000,
      maxStringScalars: maximumBytes,
    });
  } catch (error) {
    throw new TypeError(`${label} is invalid`, { cause: error });
  }
}

function record(input: unknown, label: string): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError(`${label} must be an object`);
  }
  return input as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  keys: string[],
  label: string,
): void {
  if (Object.keys(value).sort().join(",") !== [...keys].sort().join(",")) {
    throw new TypeError(`${label} fields are not canonical`);
  }
}

function pattern(
  value: unknown,
  expression: RegExp,
  label: string,
): asserts value is string {
  if (typeof value !== "string" || !expression.test(value)) {
    throw new TypeError(`${label} is invalid`);
  }
}

function hash(value: unknown, label: string): asserts value is string {
  pattern(value, HASH, label);
}

function safeId(value: unknown, label: string): asserts value is string {
  pattern(value, SAFE_ID, label);
}

function positive(value: unknown, label: string): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new TypeError(`${label} is invalid`);
  }
}

function nonnegative(value: unknown, label: string): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError(`${label} is invalid`);
  }
}

function text(value: unknown, label: string, maximum: number): asserts value is string {
  if (
    typeof value !== "string"
    || !value.trim()
    || scalarLength(value) > maximum
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)
  ) {
    throw new TypeError(`${label} is invalid`);
  }
}

function isoTime(value: unknown, label: string): asserts value is string {
  if (
    typeof value !== "string"
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)
    || new Date(value).toISOString() !== value
  ) {
    throw new TypeError(`${label} is invalid`);
  }
}

function sortedIds(
  input: unknown,
  expression: RegExp,
  label: string,
): string[] {
  if (!Array.isArray(input)) throw new TypeError(`${label} must be an array`);
  const values = input.map(value => {
    pattern(value, expression, label);
    return value;
  }).sort(utf8Compare);
  if (new Set(values).size !== values.length) {
    throw new TypeError(`${label} contains duplicates`);
  }
  return values;
}

function utf8Compare(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function freeze(value: Record<string, unknown>): Record<string, unknown> {
  return deepFreezeJson(
    canonicalJsonValue(value, {
      maxBytes: PROPOSAL_CURATION_LIMITS.toolResponseBytes * 2,
      maxDepth: 20,
      maxNodes: 200_000,
      maxStringScalars: PROPOSAL_CURATION_LIMITS.toolResponseBytes,
    }),
  ) as Record<string, unknown>;
}
