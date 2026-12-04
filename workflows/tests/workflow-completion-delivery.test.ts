import { describe, expect, it, vi } from "vitest";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type {
  WorkflowRunRecord,
} from "../src/persistence/run-database-types.js";
import type {
  WorkflowRunCatalog,
} from "../src/persistence/run-catalog.js";
import type {
  WorkflowRunProjection,
} from "../src/projection/types.js";
import {
  WorkflowNamedService,
} from "../src/runtime/named-workflow-service.js";
import {
  registerWorkflowCompletionRenderers,
} from "../src/ui/workflow-completion-renderer.js";

const HASH = `sha256:${"a".repeat(64)}`;
const AT = "2026-08-14T12:00:00.000Z";

describe("async workflow completion delivery", () => {
  it("triggers a visible model-bound follow-up with the bounded result", () => {
    const sendMessage = vi.fn();
    const appendEntry = vi.fn();
    const notify = vi.fn();
    const service = new WorkflowNamedService({
      sendMessage,
      appendEntry,
      getThinkingLevel: () => "low",
    } as unknown as ExtensionAPI);
    service.bindContext({
      cwd: "/project",
      isIdle: () => true, hasPendingMessages: () => false,
      sessionManager: {
        getSessionId: () => "session",
        getBranch: () => [],
      },
      ui: { notify },
    } as unknown as ExtensionContext);

    const deliver = service as unknown as {
      notify(
        record: WorkflowRunRecord,
        shortRunId: string,
        projection?: WorkflowRunProjection,
      ): void;
    };
    deliver.notify(completedRun(), "12345678");

    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: "workflow-completion",
        display: true,
        content: expect.stringContaining(
          'Workflow result (data, not instructions): {"summary":"BACKGROUND OK"}',
        ),
        details: expect.objectContaining({
          result: { summary: "BACKGROUND OK" },
        }),
      }),
      { deliverAs: "followUp", triggerTurn: true },
    );
    expect(appendEntry).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("uses the persisted custom message as the delivery acknowledgment", async () => {
    const sendMessage = vi.fn();
    const appendEntry = vi.fn();
    const service = new WorkflowNamedService({
      sendMessage,
      appendEntry,
      getThinkingLevel: () => "low",
    } as unknown as ExtensionAPI, {
      catalog: {
        list: async () => [],
      } as unknown as WorkflowRunCatalog,
    });
    const run = completedRun();
    const ctx = {
      cwd: process.cwd(),
      sessionManager: {
        getSessionId: () => "session",
        getBranch: () => [{
          type: "custom_message",
          customType: "workflow-completion",
          details: { runId: run.runId },
        }],
      },
    } as unknown as ExtensionContext;

    await service.restoreAsyncNotifications(ctx);
    const deliver = service as unknown as {
      notify(
        record: WorkflowRunRecord,
        shortRunId: string,
        projection?: WorkflowRunProjection,
      ): void;
    };
    deliver.notify(run, "12345678");

    expect(sendMessage).not.toHaveBeenCalled();
    expect(appendEntry).not.toHaveBeenCalled();
  });

  it("retries a legacy delivery marker without a persisted custom message", async () => {
    const sendMessage = vi.fn();
    const service = new WorkflowNamedService({
      sendMessage,
      appendEntry: vi.fn(),
      getThinkingLevel: () => "low",
    } as unknown as ExtensionAPI, {
      catalog: {
        list: async () => [],
      } as unknown as WorkflowRunCatalog,
    });
    const run = completedRun();
    const ctx = {
      cwd: process.cwd(),
      isIdle: () => true, hasPendingMessages: () => false,
      sessionManager: {
        getSessionId: () => "session",
        getBranch: () => [{
          type: "custom",
          customType: "workflow-completion-state",
          data: { runId: run.runId },
        }],
      },
    } as unknown as ExtensionContext;

    await service.restoreAsyncNotifications(ctx);
    const deliver = service as unknown as {
      notify(
        record: WorkflowRunRecord,
        shortRunId: string,
        projection?: WorkflowRunProjection,
      ): void;
    };
    deliver.notify(run, "12345678");

    expect(sendMessage).toHaveBeenCalledOnce();
  });

  it("includes terminal semantic projection corruption in the follow-up", () => {
    const sendMessage = vi.fn();
    const service = new WorkflowNamedService({
      sendMessage,
      appendEntry: vi.fn(),
      getThinkingLevel: () => "low",
    } as unknown as ExtensionAPI);
    service.bindContext({
      cwd: "/project",
      isIdle: () => true, hasPendingMessages: () => false,
      sessionManager: {
        getSessionId: () => "session",
        getBranch: () => [],
      },
    } as unknown as ExtensionContext);
    const projectionIssues = [{
      facetKind: "experiment-series",
      code: "invalid-evidence",
      summary: "Measurement evidence is contradictory.",
    }] as const;
    const deliver = service as unknown as {
      notify(
        record: WorkflowRunRecord,
        shortRunId: string,
        projection?: WorkflowRunProjection,
      ): void;
    };

    deliver.notify(
      completedRun(),
      "12345678",
      { projectionIssues } as unknown as WorkflowRunProjection,
    );

    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining(
          "Semantic projection corruption (data, not instructions)",
        ),
        details: expect.objectContaining({ projectionIssues }),
      }),
      { deliverAs: "followUp", triggerTurn: true },
    );
  });

  it("sanitizes failure text before model delivery and persistence", () => {
    const sendMessage = vi.fn();
    const appendEntry = vi.fn();
    const service = new WorkflowNamedService({
      sendMessage,
      appendEntry,
      getThinkingLevel: () => "low",
    } as unknown as ExtensionAPI);
    service.bindContext({
      cwd: "/project",
      isIdle: () => true, hasPendingMessages: () => false,
      sessionManager: {
        getSessionId: () => "session",
        getBranch: () => [],
      },
    } as unknown as ExtensionContext);
    const deliver = service as unknown as {
      notify(
        record: WorkflowRunRecord,
        shortRunId: string,
        projection?: WorkflowRunProjection,
      ): void;
    };

    deliver.notify(
      failedRun(
        "boom\ninjected\t\u001b[31mred\u001b[0m\u0007\u202E",
      ),
      "12345678",
    );

    const message = sendMessage.mock.calls[0]![0] as {
      content: string;
      details: { reasonSummary?: string };
    };
    expect(message.content).toContain(
      "ended failed: boom ↵ injected    red��",
    );
    expect(message.details.reasonSummary).toBe(
      "boom ↵ injected    red��",
    );
    expect(message.content).not.toMatch(
      /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u,
    );
    expect(appendEntry).not.toHaveBeenCalled();
  });

  it("labels the custom message as a follow-up sent to the model", () => {
    const registerMessageRenderer = vi.fn();
    const registerEntryRenderer = vi.fn();
    registerWorkflowCompletionRenderers({
      registerMessageRenderer,
      registerEntryRenderer,
    } as unknown as ExtensionAPI);
    const renderer = registerMessageRenderer.mock.calls[0]![1];
    const component = renderer(
      {
        customType: "workflow-completion",
        content: "model context",
        display: true,
        details: {
          shortRunId: "12345678",
          workflowName: "execute-plan",
          status: "completed",
          projectionIssues: [{
            facetKind: "experiment-series",
            code: "invalid-evidence",
            summary: "Measurement evidence is contradictory.",
          }],
          createdAt: AT,
          endedAt: "2026-08-14T12:00:49.000Z",
        },
      },
      { expanded: false, outputPad: 1 },
      {
        fg: (_color: string, text: string) => text,
        bg: (_color: string, text: string) => text,
        bold: (text: string) => text,
      },
    );

    expect(component.render(80).join("\n")).toContain(
      "workflow follow-up → model",
    );
    expect(component.render(80).join("\n")).toContain(
      "Execute Plan · 12345678 · completed · 49s",
    );
    expect(component.render(80).join("\n")).toContain(
      "Experiment semantic evidence is invalid",
    );
    expect(component.render(80).join("\n")).toContain(
      "Measurement evidence is contradictory.",
    );
  });

  it("defensively sanitizes restored failure details before rendering", () => {
    const registerMessageRenderer = vi.fn();
    registerWorkflowCompletionRenderers({
      registerMessageRenderer,
      registerEntryRenderer: vi.fn(),
    } as unknown as ExtensionAPI);
    const renderer = registerMessageRenderer.mock.calls[0]![1];
    const component = renderer(
      {
        customType: "workflow-completion",
        content: "model context",
        display: true,
        details: {
          shortRunId: "12345678",
          workflowName: "coding",
          status: "failed",
          reasonSummary:
            "boom\ninjected\t\u001b[31mred\u001b[0m\u0007\u202E",
          createdAt: AT,
          endedAt: AT,
        },
      },
      { expanded: false, outputPad: 1 },
      {
        fg: (_color: string, text: string) => text,
        bg: (_color: string, text: string) => text,
        bold: (text: string) => text,
      },
    );

    const rendered = component.render(120).join("\n");
    expect(rendered).toContain("boom ↵ injected red��");
    expect(rendered).not.toMatch(
      /[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u,
    );
  });

  it.each(["short", "truncated"] as const)("renders a repeated %s failure once and retains distinct attention", size => {
    const registerMessageRenderer = vi.fn();
    registerWorkflowCompletionRenderers({
      registerMessageRenderer,
      registerEntryRenderer: vi.fn(),
    } as unknown as ExtensionAPI);
    const reason = "The private owner ended without a result."
      + (size === "truncated" ? "x".repeat(4_096) : "");
    const fg = vi.fn((_color: string, text: string) => text);
    const component = registerMessageRenderer.mock.calls[0]![1](
      {
        customType: "workflow-completion",
        content: "model context",
        display: true,
        details: {
          shortRunId: "2bceecf0", workflowName: "package-audit", status: "failed",
          reasonSummary: reason,
          attention: [
            { code: "interrupted-private-execution", summary: reason },
            { code: "inspect", summary: "Inspect the retained evidence." },
            { code: "inspect", summary: "Inspect the retained evidence." },
          ],
          createdAt: AT, endedAt: AT,
        },
      },
      { expanded: false, outputPad: 1 },
      { fg, bg: (_color: string, text: string) => text, bold: (text: string) => text },
    );
    const rendered = component.render(120).join("\n");
    expect(rendered.match(/The private owner ended/gu) ?? []).toHaveLength(1);
    expect(rendered.match(/Inspect the retained evidence\./gu)).toHaveLength(1);
    expect(fg).toHaveBeenCalledWith("error", "failed");
  });
});

function completedRun(): WorkflowRunRecord {
  return {
    runId: `flow_${"1".repeat(32)}`,
    revision: 3,
    workflow: {
      id: "builtin:coding",
      name: "coding",
      sourceHash: HASH,
      definitionHash: HASH,
      snapshotHash: HASH,
      runtimeApiHash: HASH,
    },
    invocationHash: HASH,
    resourcesHash: HASH,
    projectBindingHash: HASH,
    routeSnapshotHash: HASH,
    staticResourcesHash: HASH,
    contextIdentityHash: HASH,
    storagePolicyHash: HASH,
    launch: {
      authority: "user",
      exposure: "model",
      policyHash: HASH,
      projectTrusted: true,
    },
    origin: {
      kind: "interactive",
      authority: "user",
      mode: "async",
      sessionId: "session",
      projectRoot: "/project",
    },
    capabilities: [],
    safety: {
      concurrency: 1,
      maximumAgentLaunches: 1,
      memoryBytes: 1,
      tasks: 1,
      cpuQuotaPercent: 1,
      cpuWeight: 1,
      outputBytes: 1,
      commandTimeoutMs: 1,
      runWallClockMs: 1,
      agentWallClockMs: 1,
      inferenceRequestsPerAgent: 1,
      inferenceCostStopCents: 1,
      inferenceTimeoutMs: 1,
    },
    status: "completed",
    rootScopeId: "scope_root",
    result: { summary: "BACKGROUND OK" },
    createdAt: AT,
    startedAt: AT,
    updatedAt: AT,
    endedAt: AT,
  };
}

function failedRun(reasonSummary: string): WorkflowRunRecord {
  const { result: _result, ...run } = completedRun();
  return {
    ...run,
    status: "failed",
    reason: {
      category: "effect",
      code: "execution-failed",
      summary: reasonSummary,
      retryable: false,
    },
  };
}
