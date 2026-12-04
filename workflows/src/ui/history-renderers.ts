import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { renderNamedWorkflowCall, renderNamedWorkflowResult } from "./flow-tool-renderer.js";
import { registerWorkflowCompletionRenderers } from "./workflow-completion-renderer.js";
import { registerWorkflowStatusRenderer } from "./workflow-status-renderer.js";

/**
 * Everything that draws saved session history. Registered while Pi loads the
 * extension, before it draws a resumed session; the runtime itself starts
 * later, on session_start.
 */
export function registerWorkflowHistoryRenderers(pi: ExtensionAPI): void {
  pi.registerToolRenderer((toolName, next) => toolName === "workflow"
    ? {
        renderCall: (args, theme, context) => renderNamedWorkflowCall(args as never, theme, context as never),
        renderResult: (result, options, theme, context) =>
          renderNamedWorkflowResult(result as never, options, theme, context as never),
      }
    : next());
  registerWorkflowCompletionRenderers(pi);
  registerWorkflowStatusRenderer(pi);
}
