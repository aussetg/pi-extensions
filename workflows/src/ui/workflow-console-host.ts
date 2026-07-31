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
  type WorkflowConsoleSnapshot,
} from "./workflow-console.js";
import {
  WorkflowConsoleReadModel,
} from "./workflow-console-read-model.js";

const CONSOLE_REFRESH_INTERVAL_MS = 2_000;
const CONSOLE_CHROME_ROWS = 8;
const CONSOLE_MAXIMUM_ROWS = 40;

/** Opens the project-scoped workflow console and yields focus for authoritative dialogs. */
export async function openWorkflowConsole(
  workflows: WorkflowNamedClient,
  ctx: ExtensionContext,
): Promise<void> {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("The workflow console requires Pi's interactive TUI", "error");
    return;
  }

  workflows.bindContext(ctx);
  await workflows.refreshDefinitions(ctx);
  const reader = new WorkflowConsoleReadModel({
    registry: workflows.registry,
  });
  const request = {
    projectRoot: projectRoot(ctx.cwd),
    projectTrusted: ctx.isProjectTrusted(),
  };
  const readSnapshot = async (): Promise<WorkflowConsoleSnapshot> =>
    await reader.read(request);

  let snapshot = await readSnapshot();
  const dispatcher = new WorkflowConsoleActionDispatcher({
    workflows,
    context: ctx,
    readSnapshot,
    onSnapshot: next => {
      snapshot = next;
    },
  });

  for (;;) {
    const action = await showWorkflowConsole(
      ctx,
      snapshot,
      readSnapshot,
      next => {
        snapshot = next;
      },
    );
    if (!action) return;

    await dispatcher.dispatch(action);
    try {
      snapshot = await readSnapshot();
    } catch (error) {
      ctx.ui.notify(
        `Workflow console refresh failed: ${safeError(error)}`,
        "warning",
      );
    }
  }
}

async function showWorkflowConsole(
  ctx: ExtensionContext,
  initialSnapshot: WorkflowConsoleSnapshot,
  readSnapshot: () => Promise<WorkflowConsoleSnapshot>,
  onSnapshot: (snapshot: WorkflowConsoleSnapshot) => void,
): Promise<WorkflowConsoleAction | null | undefined> {
  return await ctx.ui.custom<WorkflowConsoleAction | null>(
    (tui, theme, _keybindings, done) => {
      let settled = false;
      let disposed = false;
      let refreshing = false;
      let refreshErrorReported = false;
      const finish = (result: WorkflowConsoleAction | null): void => {
        if (settled) return;
        settled = true;
        done(result);
      };
      const component = new WorkflowConsoleComponent({
        snapshot: initialSnapshot,
        theme,
        viewportRows: viewportRows(tui.terminal.rows),
        onAction: finish,
        onChange: () => tui.requestRender(),
        onClose: () => finish(null),
      });
      const refresh = async (): Promise<void> => {
        if (settled || disposed || refreshing) return;
        refreshing = true;
        try {
          const next = await readSnapshot();
          if (settled || disposed) return;
          onSnapshot(next);
          component.setSnapshot(next);
          refreshErrorReported = false;
        } catch (error) {
          if (!refreshErrorReported && !settled && !disposed) {
            refreshErrorReported = true;
            ctx.ui.notify(
              `Workflow console refresh failed: ${safeError(error)}`,
              "warning",
            );
          }
        } finally {
          refreshing = false;
        }
      };
      const poll = setInterval(() => {
        void refresh();
      }, CONSOLE_REFRESH_INTERVAL_MS);
      poll.unref?.();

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
          clearInterval(poll);
        },
      };
    },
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
