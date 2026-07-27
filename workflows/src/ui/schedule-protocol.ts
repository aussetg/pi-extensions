import type { JsonValue } from "../types.js";
import { stableJson } from "../utils/stable-json.js";

export const SCHEDULE_PROTOCOL_MAX_BYTES = 512 * 1024;

export interface ScheduleChallengeProjection {
  action: "create" | "replace" | "renew" | "delete";
  scheduleId: string;
  challengeHash: string;
  expiresAt: string;
}

export interface ScheduleProtocolEnvelope {
  kind: string;
  ok: boolean;
  at: string;
  message: string;
  challenge?: ScheduleChallengeProjection;
  data?: JsonValue;
  error?: {
    name: string;
    message: string;
  };
}

export function createScheduleEnvelope(
  input: Omit<ScheduleProtocolEnvelope, "at">,
): ScheduleProtocolEnvelope {
  const envelope: ScheduleProtocolEnvelope = {
    at: new Date().toISOString(),
    ...input,
  };
  if (Buffer.byteLength(stableJson(envelope)) <= SCHEDULE_PROTOCOL_MAX_BYTES) {
    return Object.freeze(envelope);
  }
  const bounded: ScheduleProtocolEnvelope = {
    kind: envelope.kind,
    ok: envelope.ok,
    at: envelope.at,
    message: `${envelope.message} · oversized detail omitted`,
    ...(envelope.challenge ? { challenge: envelope.challenge } : {}),
    ...(!envelope.ok && envelope.error
      ? { error: envelope.error }
      : {}),
  };
  if (Buffer.byteLength(stableJson(bounded)) > SCHEDULE_PROTOCOL_MAX_BYTES) {
    throw new Error("Workflow schedule protocol envelope exceeds its bound");
  }
  return Object.freeze(bounded);
}

export function scheduleEnvelopeJson(
  envelope: ScheduleProtocolEnvelope,
): string {
  const result = stableJson(envelope);
  if (Buffer.byteLength(result) > SCHEDULE_PROTOCOL_MAX_BYTES) {
    throw new Error("Workflow schedule protocol envelope exceeds its bound");
  }
  return result;
}
