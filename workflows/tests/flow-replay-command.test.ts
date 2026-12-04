import { describe, expect, it } from "vitest";
import { flowHelpText, parseFlowCommand } from "../src/commands/flow-command-parser.js";

const RUN_ID = `flow_${"1".repeat(32)}`;

describe("/flow fresh-run command", () => {
  it("replays from scratch; no checkpoint replay exists", () => {
    expect(parseFlowCommand(`fresh-run ${RUN_ID} --async`)).toEqual({
      action: "fresh-run",
      sourceRunRef: RUN_ID,
      mode: "async",
    });
    expect(() => parseFlowCommand(`fresh-run ${RUN_ID} --checkpoint checkpoint_${"3".repeat(32)}`))
      .toThrow("Unknown workflow launch option: --checkpoint");
    expect(() => parseFlowCommand(`replay ${RUN_ID}`)).toThrow("Unknown /flow command: replay");
    expect(flowHelpText()).not.toContain("--checkpoint");
  });
});
