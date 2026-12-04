import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { projectRoot } from "../persistence/paths.js";
import { boundedWorkflowProjectionText } from "../projection/run-projection.js";
import type { WorkflowNamedClient } from "../runtime/named-workflow-types.js";
import {
  WorkflowConsoleActionDispatcher,
} from "./workflow-console-actions.js";
import {
  WorkflowConsoleComponent,
  type WorkflowConsoleAction,
  type WorkflowConsoleRunSummary,
  type WorkflowConsoleSnapshot,
  type WorkflowConsoleViewState,
} from "./workflow-console.js";
import {
  WorkflowConsoleReadModel,
} from "./workflow-console-read-model.js";

const CONSOLE_CHANGE_COALESCE_MS = 500;
const CONSOLE_ACTIVE_HEARTBEAT_MS = 5_000;
const CONSOLE_IDLE_HEARTBEAT_MS = 30_000;
const CONSOLE_RETRY_BASE_MS = 1_000;
const CONSOLE_RETRY_MAX_MS = 30_000;
const CONSOLE_DETAIL_DEBOUNCE_MS = 75;
const CONSOLE_CHROME_ROWS = 8;
const CONSOLE_MAXIMUM_ROWS = 40;

/** Opens the project-scoped workflow console and yields focus for authoritative dialogs. */
export async function openWorkflowConsole(
  workflows: WorkflowNamedClient,
  ctx: ExtensionContext,
  options: { signal?: AbortSignal; onOpen?(): void; onActionPending?(): void } = {},
): Promise<void> {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("The workflow console requires Pi's interactive TUI", "error");
    return;
  }

  workflows.bindContext(ctx);
  await workflows.refreshDefinitions(ctx);
  const reader = new WorkflowConsoleReadModel({
    registry: workflows.registry,
    presentation: { open: runId => workflows.open(runId, ctx) },
  });
  try {
    const request = {
      projectRoot: projectRoot(ctx.cwd),
      projectTrusted: ctx.isProjectTrusted(),
    };
    const readSnapshot = async (): Promise<WorkflowConsoleSnapshot> =>
      await reader.read(request);
    const readRunDetail = async (
      runId: string,
      shortRunId: string,
    ) => await reader.readRunDetail(request, runId, shortRunId);

    let snapshot = await readSnapshot();
    const dispatcher = new WorkflowConsoleActionDispatcher({
      workflows,
      context: ctx,
      readSnapshot,
      onActionPending: options.onActionPending,
    });
    let viewState: WorkflowConsoleViewState | undefined;

    for (;;) {
      if (options.signal?.aborted) return;
      options.onOpen?.();
      const presentation = await showWorkflowConsole(
        ctx,
        snapshot,
        viewState,
        readSnapshot,
        readRunDetail,
        listener => reader.subscribeChanges(listener),
        next => {
          snapshot = next;
        },
      );
      if (!presentation) return;
      viewState = presentation.viewState;
      if (!presentation.action) return;

      await dispatcher.dispatch(presentation.action);
      if (options.signal?.aborted) return;
      // The result now waits in the editor: get out of its way.
      if (presentation.action.kind === "insert") return;
      try {
        snapshot = await readSnapshot();
      } catch (error) {
        ctx.ui.notify(
          `Workflow console refresh failed: ${safeError(error)}`,
          "warning",
        );
      }
    }
  } finally {
    reader.close();
  }
}

interface WorkflowConsolePresentation {
  action: WorkflowConsoleAction | null;
  viewState: WorkflowConsoleViewState;
}

async function showWorkflowConsole(
  ctx: ExtensionContext,
  initialSnapshot: WorkflowConsoleSnapshot,
  initialViewState: WorkflowConsoleViewState | undefined,
  readSnapshot: () => Promise<WorkflowConsoleSnapshot>,
  readRunDetail: (
    runId: string,
    shortRunId: string,
  ) => ReturnType<WorkflowConsoleReadModel["readRunDetail"]>,
  subscribeChanges: (listener: () => void) => () => void,
  onSnapshot: (snapshot: WorkflowConsoleSnapshot) => void,
): Promise<WorkflowConsolePresentation | undefined> {
  return await ctx.ui.custom<WorkflowConsolePresentation>(
    (tui, theme, _keybindings, done) => {
      let settled = false;
      let disposed = false;
      let refreshing = false;
      let refreshErrorReported = false;
      let refreshFailures = 0;
      let refreshQueued = false;
      let refreshTimer: ReturnType<typeof setTimeout> | undefined;
      let refreshDueAt = 0;
      let presentedSnapshot = initialSnapshot;
      let detailTimer: ReturnType<typeof setTimeout> | undefined;
      let detailSequence = 0;
      let pendingDetail:
        | { runId: string; revision: number; databaseVersion: number }
        | undefined;
      let loadedDetail:
        | { runId: string; revision: number; databaseVersion: number }
        | undefined;
      const finish = (result: WorkflowConsoleAction | null): void => {
        if (settled) return;
        settled = true;
        done({
          action: result,
          viewState: component.captureViewState(),
        });
      };
      let component: WorkflowConsoleComponent;
      const scheduleRunDetail = (run: WorkflowConsoleRunSummary | undefined): void => {
        if (!run || settled || disposed) return;
        if (loadedDetail?.runId === run.runId
          && loadedDetail.revision >= run.revision
          && loadedDetail.databaseVersion === run.databaseVersion) return;
        if (pendingDetail?.runId === run.runId
          && pendingDetail.revision === run.revision
          && pendingDetail.databaseVersion === run.databaseVersion) return;
        if (detailTimer) clearTimeout(detailTimer);
        const sequence = ++detailSequence;
        pendingDetail = {
          runId: run.runId,
          revision: run.revision,
          databaseVersion: run.databaseVersion,
        };
        component.setRunDetailLoading(
          run.runId,
          run.revision,
          run.databaseVersion,
        );
        detailTimer = setTimeout(() => {
          detailTimer = undefined;
          void (async () => {
            try {
              const projection = await readRunDetail(
                run.runId,
                run.shortRunId,
              );
              if (settled || disposed || sequence !== detailSequence) return;
              loadedDetail = {
                runId: projection.runId,
                revision: projection.revision,
                databaseVersion: run.databaseVersion,
              };
              pendingDetail = undefined;
              component.setRunDetail(projection, run.databaseVersion);
            } catch (error) {
              if (settled || disposed || sequence !== detailSequence) return;
              loadedDetail = {
                runId: run.runId,
                revision: run.revision,
                databaseVersion: run.databaseVersion,
              };
              pendingDetail = undefined;
              component.setRunDetailError(
                run.runId,
                run.revision,
                run.databaseVersion,
                safeError(error),
              );
            }
          })();
        }, CONSOLE_DETAIL_DEBOUNCE_MS);
        detailTimer.unref?.();
      };
      component = new WorkflowConsoleComponent({
        snapshot: initialSnapshot,
        theme,
        viewportRows: viewportRows(tui.terminal.rows),
        ...(initialViewState ? { initialState: initialViewState } : {}),
        onAction: finish,
        onChange: () => tui.requestRender(),
        onClose: () => finish(null),
        onRunSelection: scheduleRunDetail,
      });
      scheduleRunDetail(component.selectedRunForDetail());
      const scheduleRefresh = (delayMs: number): void => {
        if (settled || disposed) return;
        if (refreshing) {
          refreshQueued = true;
          return;
        }
        const dueAt = Date.now() + delayMs;
        if (refreshTimer && refreshDueAt <= dueAt) return;
        if (refreshTimer) clearTimeout(refreshTimer);
        refreshDueAt = dueAt;
        refreshTimer = setTimeout(() => {
          refreshTimer = undefined;
          refreshDueAt = 0;
          void refresh();
        }, delayMs);
        refreshTimer.unref?.();
      };
      const refresh = async (): Promise<void> => {
        if (settled || disposed || refreshing) return;
        refreshing = true;
        try {
          const next = await readSnapshot();
          if (settled || disposed) return;
          presentedSnapshot = next;
          onSnapshot(next);
          component.setSnapshot(next);
          scheduleRunDetail(component.selectedRunForDetail());
          refreshFailures = 0;
          refreshErrorReported = false;
        } catch (error) {
          refreshFailures++;
          if (!refreshErrorReported && !settled && !disposed) {
            refreshErrorReported = true;
            ctx.ui.notify(
              `Workflow console refresh failed: ${safeError(error)}`,
              "warning",
            );
          }
        } finally {
          refreshing = false;
          if (settled || disposed) return;
          if (refreshQueued) {
            refreshQueued = false;
            scheduleRefresh(CONSOLE_CHANGE_COALESCE_MS);
          } else if (refreshFailures > 0) {
            scheduleRefresh(refreshRetryDelay(refreshFailures));
          } else {
            scheduleRefresh(consoleHeartbeatDelay(presentedSnapshot));
          }
        }
      };
      const unsubscribeChanges = subscribeChanges(() => {
        scheduleRefresh(CONSOLE_CHANGE_COALESCE_MS);
      });
      scheduleRefresh(consoleHeartbeatDelay(presentedSnapshot));

      return {
        render(width: number): string[] {
          component.setViewportRows(viewportRows(tui.terminal.rows));
          return component.render(width);
        },
        handleInput(data: string): void {
          component.handleInput(data);
        },
        invalidate(): void {
          component.invalidate();
        },
        dispose(): void {
          disposed = true;
          detailSequence++;
          unsubscribeChanges();
          if (refreshTimer) clearTimeout(refreshTimer);
          if (detailTimer) clearTimeout(detailTimer);
        },
      };
    },
  );
}

function consoleHeartbeatDelay(snapshot: WorkflowConsoleSnapshot): number {
  return snapshot.runs.some(run =>
    run.status === "queued" || run.status === "running")
    ? CONSOLE_ACTIVE_HEARTBEAT_MS
    : CONSOLE_IDLE_HEARTBEAT_MS;
}

function refreshRetryDelay(failures: number): number {
  return Math.min(
    CONSOLE_RETRY_MAX_MS,
    CONSOLE_RETRY_BASE_MS * 2 ** Math.min(10, Math.max(0, failures - 1)),
  );
}

function viewportRows(terminalRows: number): number {
  return Math.max(
    12,
    Math.min(
      CONSOLE_MAXIMUM_ROWS,
      Math.trunc(terminalRows) - CONSOLE_CHROME_ROWS,
    ),
  );
}

function safeError(error: unknown): string {
  return boundedWorkflowProjectionText(
    error instanceof Error ? error.message : String(error),
    2_048,
  );
}
