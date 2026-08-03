import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it } from "vitest";
import {
  parseWorkflow,
} from "../src/definition/workflow-frontend.js";
import type {
  ParsedWorkflow,
} from "../src/definition/workflow-types.js";
import {
  WorkflowAuthorityScopeError,
  WorkflowControlAuthorityRegistry,
  WorkflowStaleAuthorityError,
} from "../src/runtime/control-authority.js";
import {
  evaluateWorkflowControl,
  WorkflowControlExecutionError,
  WorkflowControlExecutionLimitError,
  type WorkflowHostFlow,
} from "../src/runtime/control-worker-host.js";
import {
  parseWorkflowControlProcessMessage,
} from "../src/runtime/control-protocol.js";
import {
  sha256,
  stableHash,
} from "../src/utils/hashes.js";

describe("workflow control process", () => {
  it("freezes arguments and round-trips only host-minted products", async () => {
    const workflow = parse("products", `
      import { agent, schema as s, workflow } from "pi/workflows";
      const inspect = agent({
        profile: "builtin:reviewer",
        output: s.object({ answer: s.string() }),
      });
      export default workflow({
        description: "Round-trip products.",
        input: s.object({ value: s.integer() }),
        output: s.json(),
        async run(flow, input) {
          const first = await flow.agent(inspect, { prompt: "first" });
          const second = await flow.agent(inspect, {
            prompt: "second",
            artifacts: { first },
          });
          return {
            answer: second.output.answer,
            argsFrozen: Object.isFrozen(input),
            resultFrozen: Object.isFrozen(first),
            snapshotFrozen: Object.isFrozen(flow.snapshot),
          };
        },
      });
    `);
    const authority = new WorkflowControlAuthorityRegistry("run:products");
    const artifact = product(authority, "artifact", "artifact-products");
    const first = product(authority, "agent-result", "agent-first", {
      output: { answer: "one" },
      artifact,
      published: [artifact],
    });
    const second = product(authority, "agent-result", "agent-second", {
      output: { answer: "two" },
      artifact,
      published: [],
    });
    const snapshot = authority.reference({
      kind: "launch-snapshot",
      authorityId: "launch-products",
      authorityHash: stableHash("launch-products"),
    });
    let calls = 0;
    await expect(execute(workflow, {
      agent: (_site, task, invocation) => {
        calls++;
        expect(authority.describe(task)?.family).toBe("descriptor");
        if (calls === 2) {
          const prior = (invocation as {
            artifacts: { first: object };
          }).artifacts.first;
          expect(prior).toBe(first);
          expect(authority.describe(prior)?.identity.kind)
            .toBe("agent-result");
        }
        return calls === 1 ? first : second;
      },
    }, authority, { value: 7 }, snapshot)).resolves.toEqual({
      answer: "two",
      argsFrozen: true,
      resultFrozen: true,
      snapshotFrozen: true,
    });
  });

  it("preserves independent parallel and sequential presentation contexts", async () => {
    const workflow = parse("contexts", `
      import { schema as s, workflow } from "pi/workflows";
      export default workflow({
        description: "Exercise callback contexts.",
        input: s.object({}),
        output: s.json(),
        async run(flow, _input) {
          const lanes = await flow.parallel({
            alpha: async () => "a",
            beta: async () => "b",
          });
          const items = [
            { key: "first", label: "First" },
            { key: "second", label: "Second" },
          ];
          const values: string[] = [];
          await flow.unroll(items, async () => {
            for (const item of items) {
              values.push(await flow.item(item.key, async () => item.label));
            }
          });
          return { lanes, values };
        },
      });
    `);
    const contexts = new AsyncLocalStorage<string>();
    const flow: WorkflowHostFlow = {
      parallel: async (_site, branches) => Object.fromEntries(
        await Promise.all(Object.entries(
          branches as Record<string, () => Promise<unknown>>,
        ).map(async ([key, body]) => [
          key,
          await contexts.run(`lane:${key}`, body),
        ])),
      ),
      unroll: async (_site, _items, body) =>
        await contexts.run("presentation", body as () => Promise<unknown>),
      item: async (_site, _key, body) => {
        expect(contexts.getStore()).toBe("presentation");
        return await (body as () => Promise<unknown>)();
      },
    };
    await expect(execute(
      workflow,
      flow,
      new WorkflowControlAuthorityRegistry("run:contexts"),
      {},
      undefined,
      contexts,
    )).resolves.toEqual({
      lanes: { alpha: "a", beta: "b" },
      values: ["First", "Second"],
    });
  });

  it("rejects structural lookalikes, foreign authority, and revoked authority", async () => {
    const first = new WorkflowControlAuthorityRegistry("run:first");
    const second = new WorkflowControlAuthorityRegistry("run:second");
    const foreign = product(first, "artifact", "artifact-foreign");
    expect(() => second.transport(foreign))
      .toThrow(WorkflowAuthorityScopeError);

    const stale = first.reference({
      kind: "launch-snapshot",
      authorityId: "launch-stale",
      authorityHash: stableHash("launch-stale"),
    });
    first.revoke(stale);
    expect(() => first.transport(stale)).toThrow(WorkflowStaleAuthorityError);

    const workflow = parse("lookalike", `
      import { agent, schema as s, workflow } from "pi/workflows";
      const inspect = agent({
        profile: "builtin:reviewer",
        output: s.object({ ok: s.boolean() }),
      });
      export default workflow({
        description: "Do not mint authority from JSON.",
        input: s.object({}),
        output: s.json(),
        async run(flow, _input) {
          const fake = await flow.ask({ prompt: "fake", response: s.json() });
          return (await flow.agent(inspect, {
            prompt: "inspect",
            artifacts: { fake: fake as never },
          })).output;
        },
      });
    `);
    const authority = new WorkflowControlAuthorityRegistry("run:lookalike");
    const artifact = product(authority, "artifact", "artifact-lookalike");
    const result = product(authority, "agent-result", "agent-lookalike", {
      output: { ok: true },
      artifact,
      published: [],
    });
    await expect(execute(workflow, {
      ask: () => ({
        authorityId: "artifact-lookalike",
        authorityHash: stableHash("fake"),
      }),
      agent: (_site, _task, invocation) => {
        const fake = (invocation as {
          artifacts: { fake: object };
        }).artifacts.fake;
        expect(authority.describe(fake)).toBeUndefined();
        return result;
      },
    }, authority)).resolves.toEqual({ ok: true });
  });

  it("rejects changed executable source sites and descriptors", async () => {
    const parsed = parse("instrumentation", `
      import { agent, schema as s, workflow } from "pi/workflows";
      const inspect = agent({
        profile: "builtin:reviewer",
        output: s.object({ ok: s.boolean() }),
      });
      export default workflow({
        description: "Check instrumentation.",
        input: s.object({}),
        output: s.json(),
        async run(flow, _input) {
          return (await flow.agent(inspect, { prompt: "x" })).output;
        },
      });
    `);
    const changedSite = changedExecutable(
      parsed,
      parsed.executableSource.replace(
        '__flowSourceSite("site-000000")',
        '__flowSourceSite("site-999999")',
      ),
    );
    await expect(execute(
      changedSite,
      {},
      new WorkflowControlAuthorityRegistry("run:changed-site"),
    )).rejects.toThrow("Unknown workflow source site site-999999");

    const changedDescriptor = changedExecutable(
      parsed,
      parsed.executableSource.replace(
        'profile: "builtin:reviewer"',
        'profile: "builtin:researcher"',
      ),
    );
    await expect(execute(
      changedDescriptor,
      {},
      new WorkflowControlAuthorityRegistry("run:changed-descriptor"),
    )).rejects.toThrow(
      "Workflow descriptor differs from its reviewed definition",
    );
  });

  it("kills runaway continuations and bounds host wire values", async () => {
    const runaway = parse("runaway", `
      import { schema as s, workflow } from "pi/workflows";
      export default workflow({
        description: "Run forever after one continuation.",
        input: s.object({}),
        output: s.json(),
        async run(_flow, _input) {
          await 0;
          while (true) {}
        },
      });
    `);
    await expect(execute(
      runaway,
      {},
      new WorkflowControlAuthorityRegistry("run:runaway"),
      {},
      undefined,
      undefined,
      50,
    )).rejects.toBeInstanceOf(WorkflowControlExecutionLimitError);

    const wire = parse("wire", `
      import { schema as s, workflow } from "pi/workflows";
      export default workflow({
        description: "Bound host values.",
        input: s.object({}),
        output: s.json(),
        async run(flow, _input) {
          return await flow.ask({ prompt: "value", response: s.json() });
        },
      });
    `);
    await expect(execute(
      wire,
      { ask: () => "x".repeat(4 * 1024 * 1024 + 1) },
      new WorkflowControlAuthorityRegistry("run:wire-bytes"),
    )).rejects.toBeInstanceOf(WorkflowControlExecutionLimitError);
    await expect(execute(
      wire,
      { ask: () => Array.from({ length: 50_001 }, () => null) },
      new WorkflowControlAuthorityRegistry("run:wire-nodes"),
    )).rejects.toBeInstanceOf(WorkflowControlExecutionLimitError);
  });

  it("aborts pending host calls and reports control-process death", async () => {
    const workflow = parse("pending", `
      import { agent, schema as s, workflow } from "pi/workflows";
      const inspect = agent({
        profile: "builtin:reviewer",
        output: s.object({ ok: s.boolean() }),
      });
      export default workflow({
        description: "Wait for the host.",
        input: s.object({}),
        output: s.json(),
        async run(flow, _input) {
          return (await flow.agent(inspect, { prompt: "wait" })).output;
        },
      });
    `);
    const controller = new AbortController();
    const reason = new Error("cancelled by test");
    const pending = evaluateWorkflowControl({
      workflow,
      flow: { agent: async () => await new Promise(() => {}) },
      args: {},
      authority: new WorkflowControlAuthorityRegistry("run:abort"),
      signal: controller.signal,
      rootContext: "root",
      currentContext: () => "root",
      runInContext: (_context, body) => body(),
    });
    setTimeout(() => controller.abort(reason), 20);
    await expect(pending).rejects.toBe(reason);

    const crashed = evaluateWorkflowControl({
      workflow,
      flow: {
        agent: async () =>
          await new Promise(resolve => setTimeout(resolve, 1_000)),
      },
      args: {},
      authority: new WorkflowControlAuthorityRegistry("run:crash"),
      signal: new AbortController().signal,
      rootContext: "root",
      currentContext: () => "root",
      runInContext: (_context, body) => body(),
      onControlStart: pid =>
        setImmediate(() => process.kill(pid, "SIGKILL")),
    });
    await expect(crashed).rejects.toBeInstanceOf(
      WorkflowControlExecutionError,
    );
  });

  it("rejects malformed worker protocol messages", () => {
    expect(() => parseWorkflowControlProcessMessage({
      type: "host-call",
      requestId: "request-1",
      invocationId: "root",
      method: "agent",
      args: { type: "array", values: [] },
      unexpected: true,
    })).toThrow(/unexpected fields/u);
    expect(() => parseWorkflowControlProcessMessage({
      type: "host-call",
      requestId: "request-1",
      invocationId: "root",
      method: "candidate",
      args: { type: "array", values: [] },
    })).toThrow(/Unknown workflow async method candidate/u);
    expect(() => parseWorkflowControlProcessMessage({
      type: "metric-call",
      requestId: "request-1",
      invocationId: "root",
      referenceId: "metric-1",
      method: "summary",
      args: { type: "array", values: [] },
    })).toThrow(/Unknown workflow control message metric-call/u);
  });
});

function parse(name: string, source: string): ParsedWorkflow {
  return parseWorkflow(source, { fileName: `${name}.flow.ts` });
}

async function execute(
  workflow: ParsedWorkflow,
  flow: WorkflowHostFlow,
  authority: WorkflowControlAuthorityRegistry,
  args: Record<string, unknown> = {},
  snapshot?: object,
  storage?: AsyncLocalStorage<string>,
  segmentTimeoutMs?: number,
): Promise<unknown> {
  const contexts = storage ?? new AsyncLocalStorage<string>();
  return await contexts.run("root", async () =>
    await evaluateWorkflowControl({
      workflow,
      flow,
      args,
      ...(snapshot ? { snapshot } : {}),
      authority,
      signal: new AbortController().signal,
      rootContext: "root",
      currentContext: () => contexts.getStore() ?? "missing",
      runInContext: (context, body) => contexts.run(context, body),
      ...(segmentTimeoutMs === undefined ? {} : { segmentTimeoutMs }),
    }));
}

function product(
  authority: WorkflowControlAuthorityRegistry,
  kind: "artifact" | "agent-result",
  authorityId: string,
  privateAuthority: Readonly<Record<string, unknown>> = {},
): object {
  return authority.product({
    kind,
    authorityId,
    authorityHash: stableHash({ kind, authorityId }),
  }, privateAuthority);
}

function changedExecutable(
  workflow: ParsedWorkflow,
  executableSource: string,
): ParsedWorkflow {
  const clone = structuredClone(workflow);
  clone.executableSource = executableSource;
  clone.transform.executableSourceHash = sha256(executableSource);
  return clone;
}
