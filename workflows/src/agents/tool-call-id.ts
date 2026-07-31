export const AGENT_TOOL_CALL_ID_MAX_SCALARS = 256;
export const AGENT_TOOL_CALL_ID_MAX_BYTES = 1_024;

const UNSAFE_TOOL_CALL_ID = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;

/**
 * Provider tool-call IDs are opaque correlation tokens.
 *
 * In particular, Pi's OpenAI Responses adapters preserve both the call ID and
 * response-item ID as `call_…|fc_…` or `call_…|ctc_…`. Do not apply the
 * workflow runtime's internal identifier grammar or infer provider semantics
 * from either side of that delimiter.
 */
export function isAgentToolCallId(value: unknown): value is string {
  if (typeof value !== "string"
    || value.length === 0
    || value.length > AGENT_TOOL_CALL_ID_MAX_SCALARS * 2
    || UNSAFE_TOOL_CALL_ID.test(value)) {
    return false;
  }
  const scalars = Array.from(value);
  if (scalars.length > AGENT_TOOL_CALL_ID_MAX_SCALARS) return false;
  const bytes = Buffer.from(value, "utf8");
  return bytes.byteLength <= AGENT_TOOL_CALL_ID_MAX_BYTES
    && bytes.toString("utf8") === value;
}

export function assertAgentToolCallId(
  value: unknown,
  label = "agent tool call id",
): string {
  if (!isAgentToolCallId(value)) throw new TypeError(`Invalid ${label}`);
  return value;
}
