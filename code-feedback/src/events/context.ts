import { Text } from "@earendil-works/pi-tui";
import { renderCodeFeedbackFromDetails } from "../../../rich-tools/src/code-feedback.ts";
import { renderDelayedContextMessage } from "../render.ts";
import { consumeDelayedFeedback, type CodeFeedbackRuntime } from "../runtime.ts";
import type { PiApi } from "../pi.ts";
import { CODE_FEEDBACK_DETAILS_KEY } from "../types.ts";

const messageType = "code-feedback:delayed-diagnostics";

export function takeDelayedMessage(runtime: CodeFeedbackRuntime) {
  if (!runtime.config.enabled || !runtime.config.lsp.enabled) return;
  if (!runtime.config.contextInjection) return;
  if (!runtime.projectTrusted) return;

  const delayed = consumeDelayedFeedback(runtime, 3);
  if (delayed.length === 0) return;

  return {
    customType: messageType,
    content: renderDelayedContextMessage(delayed),
    details: {
      [CODE_FEEDBACK_DETAILS_KEY]: { edits: delayed.map((entry) => entry.edit) },
    },
    display: true,
  };
}

export function registerDelayedFeedback(pi: PiApi, runtime: CodeFeedbackRuntime) {
  pi.registerMessageRenderer(messageType, (message, { expanded }, theme) =>
    renderCodeFeedbackFromDetails(message.details, theme, {
      expanded, cwd: runtime.projectRoot, title: "delayed code feedback", leadingBlank: true,
    }) ?? new Text(theme.fg("muted", "Delayed diagnostic details unavailable"), 1, 1));
  pi.on("before_agent_start", () => {
    const message = takeDelayedMessage(runtime);
    if (message) return { message };
  });
  pi.on("turn_end", (event) => {
    const { entries, outcome } = event as { entries: unknown[]; outcome: string };
    if (outcome !== "completed") return;
    const message = takeDelayedMessage(runtime);
    if (message) return { entries: [...entries, { type: "custom_message", ...message }] };
  });
}
