import { describe, expect, it } from "vitest";
import {
  AGENT_TOOL_CALL_ID_MAX_SCALARS,
  assertAgentToolCallId,
  isAgentToolCallId,
} from "../src/agents/tool-call-id.js";

describe("agent tool-call IDs", () => {
  it("preserves bounded provider correlation tokens without parsing their shape", () => {
    const ids = [
      "call_plain",
      "call_function|fc_response_item",
      "call_custom|ctc_response_item",
      "provider#future?call=item",
      "λ".repeat(AGENT_TOOL_CALL_ID_MAX_SCALARS),
    ];

    for (const id of ids) {
      expect(isAgentToolCallId(id)).toBe(true);
      expect(assertAgentToolCallId(id)).toBe(id);
    }
  });

  it.each([
    ["empty", ""],
    ["too long", "a".repeat(AGENT_TOOL_CALL_ID_MAX_SCALARS + 1)],
    ["newline", "call_one\ncall_two"],
    ["NUL", "call_one\0call_two"],
    ["C1 control", "call_one\u0085call_two"],
    ["Unicode line separator", "call_one\u2028call_two"],
    ["unpaired surrogate", "call_one\ud800call_two"],
  ])("rejects %s values", (_label, id) => {
    expect(isAgentToolCallId(id)).toBe(false);
    expect(() => assertAgentToolCallId(id)).toThrow("Invalid agent tool call id");
  });
});
