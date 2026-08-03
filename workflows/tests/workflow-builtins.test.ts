import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, describe, expect, it } from "vitest";
import {
  WorkflowRegistry,
} from "../src/registry/structured-workflows.js";
import {
  WorkflowControlAuthorityRegistry,
} from "../src/runtime/control-authority.js";
import {
  evaluateWorkflowControl,
  loadWorkflowControlDefinition,
  type WorkflowHostFlow,
} from "../src/runtime/control-worker-host.js";
import type {
  ParsedWorkflow,
} from "../src/definition/workflow-types.js";
import {
  stableHash,
} from "../src/utils/hashes.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const BUILTINS = path.join(ROOT, "src", "builtins");
const CORPUS = path.join(
  ROOT,
  "tests",
  "conformance",
  "typecheck",
  "corpus",
);
const NAMES = [
  "coding",
  "execute-plan",
  "goal",
  "optimize",
  "package-audit",
  "research",
] as const;
const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(root =>
    fs.promises.rm(root, { recursive: true, force: true })));
});

describe("workflow builtins", () => {
  it("installs the exact six reviewed corpus definitions", async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "workflow-builtins-"),
    );
    temporaryRoots.push(root);
    const registry = new WorkflowRegistry();
    await registry.refresh(root, {
      builtinDir: BUILTINS,
      userDir: path.join(root, "missing-user-workflows"),
      includeProject: false,
    });

    expect(registry.listInvalid()).toEqual([]);
    expect(registry.list().map(ref => [ref.name, ref.exposure])).toEqual(
      NAMES.map(name => [name, "model"]),
    );
    for (const name of NAMES) {
      const ref = registry.resolve(`builtin:${name}`);
      expect(fs.readFileSync(ref.path, "utf8")).toBe(
        fs.readFileSync(path.join(CORPUS, `${name}.flow.ts`), "utf8"),
      );
      await expect(loadWorkflowControlDefinition(ref.parsed))
        .resolves.toBeUndefined();
    }
  }, 30_000);

  it("pins proposal-native producer and receiver operation shapes", async () => {
    const definitions = await builtinRegistry();
    for (const name of ["coding", "goal", "optimize"] as const) {
      const parsed = definitions.resolve(`builtin:${name}`).parsed;
      expect(parsed.operations.map(operation => operation.method))
        .toEqual(["agent", "agent"]);
      expect(agentProfiles(parsed)).toEqual([
        ["builtin:proposal-producer", "proposal"],
        ["builtin:proposal-receiver", "snapshot"],
      ]);
      expect(parsed.review.capabilities).toEqual([
        "candidate-write",
        "mediated-network",
        "read-project",
      ]);
    }

    const executePlan = definitions.resolve("builtin:execute-plan").parsed;
    expect(executePlan.operations.map(operation => operation.method))
      .toEqual(["agent", "agent", "agent"]);
    expect(agentProfiles(executePlan)).toEqual([
      ["builtin:researcher", "snapshot"],
      ["builtin:proposal-producer", "proposal"],
      ["builtin:proposal-receiver", "snapshot"],
    ]);
  });

  it("executes each proposal-native control program through one disposition", async () => {
    const definitions = await builtinRegistry();
    for (const name of ["coding", "goal", "optimize"] as const) {
      const parsed = definitions.resolve(`builtin:${name}`).parsed;
      const profiles: string[] = [];
      const output = await execute(parsed, {
        agent: (_site, task) => {
          const profile = taskProfile(task);
          profiles.push(profile);
          return product(
            name,
            profiles.length,
            profile === "builtin:proposal-producer"
              ? { summary: `${name} proposal` }
              : { status: "applied", changedPaths: ["src/value.ts"] },
          );
        },
      }, input(name));
      expect(profiles).toEqual([
        "builtin:proposal-producer",
        "builtin:proposal-receiver",
      ]);
      expect(output).toEqual({
        status: "applied",
        changedPaths: ["src/value.ts"],
      });
    }
  });

  it("executes execute-plan through plan, producer, and receiver", async () => {
    const parsed = (await builtinRegistry())
      .resolve("builtin:execute-plan").parsed;
    const profiles: string[] = [];
    const output = await execute(parsed, {
      agent: (_site, task) => {
        const profile = taskProfile(task);
        profiles.push(profile);
        const value = profile === "builtin:researcher"
          ? {
              summary: "plan",
              points: [{
                id: "change",
                objective: "make the change",
                checks: ["test"],
              }],
              finalChecks: ["test"],
            }
          : profile === "builtin:proposal-producer"
            ? { summary: "implemented" }
            : { status: "applied", changedPaths: ["src/value.ts"] };
        return product("execute-plan", profiles.length, value);
      },
    }, { objective: "Implement the plan." });

    expect(profiles).toEqual([
      "builtin:researcher",
      "builtin:proposal-producer",
      "builtin:proposal-receiver",
    ]);
    expect(output).toEqual({
      status: "applied",
      changedPaths: ["src/value.ts"],
    });
  });
});

async function builtinRegistry(): Promise<WorkflowRegistry> {
  const root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "workflow-builtins-runtime-"),
  );
  temporaryRoots.push(root);
  const value = new WorkflowRegistry();
  await value.refresh(root, {
    builtinDir: BUILTINS,
    userDir: path.join(root, "missing-user-workflows"),
    includeProject: false,
  });
  return value;
}

function agentProfiles(
  workflow: ParsedWorkflow,
): Array<[string, "snapshot" | "proposal"]> {
  return workflow.descriptors
    .filter(descriptor => descriptor.kind === "agent-task")
    .map(descriptor => [descriptor.profile, descriptor.workspace]);
}

function input(name: "coding" | "goal" | "optimize") {
  if (name !== "optimize") return { objective: `Run ${name}.` };
  return {
    objective: "Reduce latency.",
    writePaths: ["src"],
    evaluator: "builtin:bench",
    metrics: {
      primary: { output: "latency", direction: "minimize" },
    },
  };
}

function product(name: string, ordinal: number, output: object): object {
  const authority = currentAuthority;
  if (!authority) throw new Error("Builtin test authority is unavailable");
  return authority.product({
    kind: "agent-result",
    authorityId: `agent-${name}-${ordinal}`,
    authorityHash: stableHash({ name, ordinal, output }),
  }, {
    output,
    artifact: authority.product({
      kind: "artifact",
      authorityId: `artifact-${name}-${ordinal}`,
      authorityHash: stableHash({ name, ordinal }),
    }),
    published: [],
  });
}

let currentAuthority: WorkflowControlAuthorityRegistry | undefined;

async function execute(
  workflow: ParsedWorkflow,
  flow: WorkflowHostFlow,
  args: Record<string, unknown>,
): Promise<unknown> {
  const authority = new WorkflowControlAuthorityRegistry(
    `builtin-test:${workflow.installedName}`,
  );
  const contexts = new AsyncLocalStorage<string>();
  currentAuthority = authority;
  try {
    return await contexts.run("root", async () =>
      await evaluateWorkflowControl({
        workflow,
        flow,
        args,
        authority,
        signal: new AbortController().signal,
        rootContext: "root",
        currentContext: () => contexts.getStore() ?? "missing",
        runInContext: (context, body) => contexts.run(context, body),
      }));
  } finally {
    currentAuthority = undefined;
  }
}

function taskProfile(task: unknown): string {
  const authority = currentAuthority?.describe(task);
  if (authority?.family !== "descriptor") {
    throw new Error("Builtin agent task lost descriptor authority");
  }
  return String(
    (authority.privateAuthority as { profile: string }).profile,
  );
}
