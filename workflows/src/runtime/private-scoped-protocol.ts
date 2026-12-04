/* Requests from authored control (the unprivileged scoped control process) to
 * the root scope owner, one JSON object per mailbox ordinal. This module is
 * their only shape check: the owner works with `ScopedRequest`, never with raw
 * JSON. Meaning (is this lease issued, is this site admitted) stays with the
 * owner and its custody. */

export interface EvidenceMount { objectName: string; destination: string }
export interface JoinLane { scopeId: string; outcome: string; terminalKey: string }
export type LaneOutcome = "success" | "failure" | "cancelled";

export type ScopedRequest =
  | { kind: "stop-wait" }
  /** Experiments validate their own bodies against the run's admission. */
  | { kind: "measure"; body: Record<string, unknown> }
  | { kind: "settle-experiment"; body: Record<string, unknown> }
  | { kind: "command-acquire"; operationId: string; scopeId: string;
    descriptorSourceSite: string; bindingHash: string; args: unknown }
  | { kind: "command-start"; operationId: string }
  | { kind: "command-cancel"; operationId: string }
  | { kind: "acquire"; operationId: string; attemptId: string; executionId: string; scopeId: string;
    descriptorSourceSite: string; bindingHash: string }
  | { kind: "start"; ordinal: number; mounts: EvidenceMount[] }
  | { kind: "cancel"; ordinal: number }
  | { kind: "research"; ordinal: number; request: number }
  | { kind: "finalized"; ordinal: number; association: unknown }
  | { kind: "fork"; parentScopeId: string; operationId: string; sourceSite: string;
    structure: "map" | "parallel"; children: string[] }
  | { kind: "terminal"; scopeId: string; operationId: string; outcome: LaneOutcome; terminalKey: string }
  | { kind: "join"; parentScopeId: string; operationId: string; lanes: JoinLane[] };

/** At most this many incoming evidence trees per SDK. */
export const MAXIMUM_EVIDENCE_MOUNTS = 192;
/** SDK ordinals are issued 1..64 per run. */
export const MAXIMUM_SDK_ORDINAL = 64;

const ID = /^[a-z]+_[a-f0-9]{32}$/u;
const OBJECT = /^obj_[a-f0-9]{32}$/u;
const INCOMING = /^\/inputs\/incoming\/[a-z0-9_-]{1,128}\/workspace$/u;

type Json = Record<string, unknown>;
const object = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);

/** Field readers for one request. Each returns the typed value or throws. */
function fields(kind: string, value: Json) {
  const refuse = (field: string): never => {
    throw new Error(`Private control request ${kind} has an invalid ${field}`);
  };
  return {
    id: (field: string, raw = value[field]) => typeof raw === "string" && ID.test(raw) ? raw : refuse(field),
    text: (field: string, raw = value[field]) => typeof raw === "string" ? raw : refuse(field),
    ordinal: (field: string, maximum: number) => {
      const raw = value[field];
      return Number.isSafeInteger(raw) && Number(raw) >= 1 && Number(raw) <= maximum ? Number(raw) : refuse(field);
    },
    list: (field: string, maximum = Infinity) => {
      const raw = value[field];
      return Array.isArray(raw) && raw.length <= maximum ? raw as unknown[] : refuse(field);
    },
    refuse,
  };
}

function mounts(f: ReturnType<typeof fields>): EvidenceMount[] {
  const destinations = new Set<string>();
  return f.list("mounts", MAXIMUM_EVIDENCE_MOUNTS).map(mount => {
    if (!object(mount) || typeof mount.objectName !== "string" || !OBJECT.test(mount.objectName)
      || typeof mount.destination !== "string" || !INCOMING.test(mount.destination)
      || destinations.has(mount.destination)) return f.refuse("evidence mount");
    destinations.add(mount.destination);
    return { objectName: mount.objectName, destination: mount.destination };
  });
}

export function parseScopedRequest(value: unknown): ScopedRequest {
  if (!object(value)) throw new Error("Private control request is not a JSON object");
  const kind = value.kind, f = fields(String(kind), value);
  switch (kind) {
    case "stop-wait": return { kind };
    case "measure": return { kind, body: value };
    case "settle-experiment": return { kind, body: value };
    case "command-acquire":
      return { kind, operationId: f.id("operationId"), scopeId: f.id("scopeId"),
        descriptorSourceSite: f.text("descriptorSourceSite"), bindingHash: f.text("bindingHash"), args: value.args };
    case "command-start": return { kind, operationId: f.id("operationId") };
    case "command-cancel": return { kind, operationId: f.id("operationId") };
    case "acquire":
      return { kind, operationId: f.id("operationId"), attemptId: f.id("attemptId"),
        executionId: f.id("executionId"), scopeId: f.id("scopeId"),
        descriptorSourceSite: f.text("descriptorSourceSite"), bindingHash: f.text("bindingHash") };
    case "start": return { kind, ordinal: f.ordinal("ordinal", MAXIMUM_SDK_ORDINAL), mounts: mounts(f) };
    case "cancel": return { kind, ordinal: f.ordinal("ordinal", MAXIMUM_SDK_ORDINAL) };
    case "research":
      return { kind, ordinal: f.ordinal("ordinal", MAXIMUM_SDK_ORDINAL), request: f.ordinal("request", Number.MAX_SAFE_INTEGER) };
    case "finalized": return { kind, ordinal: f.ordinal("ordinal", MAXIMUM_SDK_ORDINAL), association: value.association };
    case "fork": {
      const structure = value.structure;
      if (structure !== "map" && structure !== "parallel") return f.refuse("structure");
      return { kind, parentScopeId: f.id("parentScopeId"), operationId: f.id("operationId"),
        sourceSite: f.text("sourceSite"), structure, children: f.list("children").map(child => f.id("child scope", child)) };
    }
    case "terminal": {
      const outcome = value.outcome;
      if (outcome !== "success" && outcome !== "failure" && outcome !== "cancelled") return f.refuse("outcome");
      return { kind, scopeId: f.id("scopeId"), operationId: f.id("operationId"), outcome, terminalKey: f.text("terminalKey") };
    }
    case "join":
      return { kind, parentScopeId: f.id("parentScopeId"), operationId: f.id("operationId"),
        lanes: f.list("lanes").map(lane => object(lane)
          ? { scopeId: f.text("lane scopeId", lane.scopeId), outcome: f.text("lane outcome", lane.outcome),
            terminalKey: f.text("lane terminalKey", lane.terminalKey) }
          : f.refuse("lane")) };
    default: throw new Error(`Private control request kind ${JSON.stringify(kind)} is not admitted`);
  }
}
