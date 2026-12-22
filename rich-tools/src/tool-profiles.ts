import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCurrentTools } from "@earendil-works/pi-ai";
import { createToolProfilePolicy, usesOpenAIToolProfile } from "./policy.ts";
import { addPromptSection } from "./prompt-section.ts";
import { registerApplyPatchTool } from "./tool.ts";
import { registerViewImageTool } from "./view-image-tool.ts";

export function registerToolProfileTools(pi: ExtensionAPI): void {
  const policy = createToolProfilePolicy(pi);
  // The transcript records apply_patch, not which native editors it replaced.
  // Keep that distinction on the current branch, outside the model's context.
  const entryType = "rich-tools:hidden-editors";
  let savedEditors: string[] = [];

  function apply(ctx: ExtensionContext) {
    const hidden = policy.apply(ctx);
    if (hidden.join(",") !== savedEditors.join(",")) {
      pi.appendEntry(entryType, hidden);
      savedEditors = hidden;
    }
  }

  function restore(ctx: ExtensionContext, reason: Parameters<typeof policy.captureBaseline>[0]) {
    const entry = ctx.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === entryType);
    const data = entry?.type === "custom" ? entry.data : undefined;
    savedEditors = Array.isArray(data) ? data.filter(name => name === "edit" || name === "write") : [];
    policy.captureBaseline(reason, savedEditors);
    apply(ctx);
  }

  registerApplyPatchTool(pi);
  registerViewImageTool(pi);

  pi.on("session_start", async (event, ctx) => {
    restore(ctx, event.reason);
  });
  pi.on("session_tree", (_event, ctx) => restore(ctx, "resume"));

  // After session_start, late-registered tools are available.
  // Pi keeps surviving tools in registry order on restore. If only the order
  // differs, put the recorded order back before Pi renders the system prompt.
  pi.on("resources_discover", (_event, ctx) => {
    const system = ctx.sessionManager.getBranch().flatMap(entry =>
      entry.type === "message" && entry.message.role === "system" ? [entry.message] : []);
    const saved = getCurrentTools(system).map(tool => tool.name);
    const active = new Set(pi.getActiveTools());
    if (saved.length !== active.size || !saved.every(name => active.has(name))) return;
    const current = [...active];
    const first = saved.findIndex((name, index) => name !== current[index]);
    if (first !== -1) {
      // setActiveTools alone can't reorder tools that are already active.
      pi.setActiveTools(saved.slice(0, first));
      pi.setActiveTools(saved);
    }
  });

  pi.on("model_select", async (_event, ctx) => {
    apply(ctx);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    apply(ctx);

    const activeTools = new Set(pi.getActiveTools());
    const lines = [
      usesOpenAIToolProfile(ctx)
        ? "- The file convenience tools read/edit/write/grep/find/ls are intentionally hidden for this model family."
        : "- The read tool is intentionally hidden. Use bash to read text files.",
    ];

    if (activeTools.has("bash")) {
      lines.push("- Use bash for repository inspection: ls, find, rg, sed, git, and test commands.");
    }

    if (activeTools.has("view_image")) {
      lines.push("- Use view_image to inspect image files.");
    }

    if (activeTools.has("analyze_image")) {
      lines.push("- Use analyze_image with a path and a specific prompt to analyze images through a vision model. You cannot view images directly.");
    }

    if (activeTools.has("apply_patch")) {
      lines.push(
        "- Prefer the native apply_patch tool for directly authored file edits.",
        "- Use the apply_patch executable for programmatically generated patches only when bash advertises the managed bridge; both routes share the same edit pipeline.",
        "- Send one complete patch beginning with *** Begin Patch, containing one or more *** Add/Update/Delete File sections, and ending with *** End Patch.",
        "- In *** Add File sections, prefix every content line with '+'.",
        "- In *** Update File sections, use @@ hunks whose lines begin with space, '+', or '-'.",
      );
    }

    addPromptSection(event, "tool_profile", lines.join("\n"));
  });
}
