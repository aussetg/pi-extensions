import { describe, expect, it } from "vitest";
import { semanticRuntimeFixture } from "./fixtures/semantic-runtime.js";
import { completeWorkflowOperations } from "../src/persistence/complete-operations.js";

const SOURCE = (count: number) => `
import { command, schema as s, workflow } from "pi/workflows";
const inspect = command({ profile: "user:probe", effect: "read-only", output: "text" });
export default workflow({
  description: "Complete recovery traversal.", input: s.object({}), output: s.object({}),
  async run(flow, _input) {
    for (let i = 0; i < ${count}; i++) await flow.command(inspect);
    await flow.parallel({ late: async () => {
      return await flow.map(["one"], async () => true, { key: value => value });
    } });
    return {};
  }
});`;

describe("complete operation recovery", () => {
  it.each([255, 256, 1024])("lists every operation after %s operations from real SQLite", async count => {
    const f = await semanticRuntimeFixture(SOURCE(count), `late-${count}`);
    try {
      const outcome = await f.runtime({ command: { async execute() {
        return { ok: true, exitCode: 0, durationMs: 1, output: "ok" };
      } } }).run();
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: "completed" });
      const all = completeWorkflowOperations(f.database);
      expect(all).toHaveLength(count + 2);
      expect(f.database.listOperations()).toHaveLength(Math.min(count + 2, 256));
      expect(all.filter(o => o.kind === "parallel" || o.kind === "map").map(o => o.kind)).toEqual(["parallel", "map"]);
      f.database.validateIntegrity();
    } finally { await f.close(); }
  }, 30_000);

  it("refuses a nonadvancing full page rather than looping", () => {
    const page = Array.from({ length: 256 }, (_, ordinal) => ({ ordinal }));
    expect(() => completeWorkflowOperations({ listOperations: () => page } as never)).toThrow("did not advance");
  });

  it("refuses traversal above the admitted semantic bound", () => {
    expect(() => completeWorkflowOperations({ listOperations: ({ afterOrdinal = -1 }: any) =>
      Array.from({ length: 256 }, (_, i) => ({ ordinal: afterOrdinal + i + 1 })),
    } as never)).toThrow("admission bound");
  });
});
