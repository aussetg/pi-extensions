import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createToolProfilePolicy, usesOpenAIToolProfile } from "./policy.ts";
import { registerApplyPatchTool } from "./tool.ts";
import { registerViewImageTool } from "./view-image-tool.ts";

export function registerToolProfileTools(pi: ExtensionAPI): void {
  const policy = createToolProfilePolicy(pi);

  registerApplyPatchTool(pi);
  registerViewImageTool(pi);

  pi.on("session_start", async (event, ctx) => {
    policy.captureBaseline(event.reason);
    policy.apply(ctx);
  });

  pi.on("model_select", async (_event, ctx) => {
    policy.apply(ctx);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    policy.apply(ctx);

    const activeTools = new Set(pi.getActiveTools());
    const lines = [
      "\n\n# Tool profile",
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

    return {
      systemPrompt: `${event.systemPrompt}${lines.join("\n")}\n`,
    };
  });
}
