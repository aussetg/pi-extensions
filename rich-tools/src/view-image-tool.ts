import {
  createReadToolDefinition,
  type AgentToolUpdateCallback,
  type ExtensionAPI,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import path from "node:path";
import { Type } from "typebox";
import { renderReadResult, renderViewImageCall } from "./rich-tools/render.ts";
import type { ShellContextLike, ThemeLike, ToolResultLike } from "./rich-tools/util.ts";

type RenderOptions = { expanded: boolean; isPartial: boolean };

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

const VIEW_IMAGE_PARAMS = Type.Object(
  {
    path: Type.String({ description: "Path to the image file to view (png, jpg, jpeg, gif, or webp)" }),
  },
  { additionalProperties: false },
);

export function registerViewImageTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "view_image",
    defaultActive: false,
    label: "view_image",
    description: "View an image file. Supports png, jpg, jpeg, gif, and webp images.",
    promptSnippet: "Inspect a local image.",
    parameters: VIEW_IMAGE_PARAMS,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    // Models often send this along with the command that renders the image.
    // One sequential tool makes Pi run the whole batch in order.
    executionMode: "sequential",
    renderShell: "self",

    renderCall(args: unknown, theme: ThemeLike, context?: ShellContextLike) {
      return renderViewImageCall(args, theme, context);
    },

    renderResult(
      result: ToolResultLike,
      options: RenderOptions,
      theme: ThemeLike,
      context?: ShellContextLike,
    ) {
      return renderReadResult(result, options, theme, context);
    },

    async execute(
      toolCallId: string,
      params: { path: string },
      signal: AbortSignal | undefined,
      onUpdate: AgentToolUpdateCallback<unknown> | undefined,
      ctx: ExtensionToolContext,
    ) {
      if (!ctx.model?.input?.includes("image")) {
        throw new Error("This model cannot view images directly. Use analyze_image with a path and a prompt instead.");
      }
      const imagePath = typeof params.path === "string" ? params.path : "";
      const extension = path.extname(imagePath).toLowerCase();
      if (!IMAGE_EXTENSIONS.has(extension)) {
        throw new Error("view_image only supports image files with .png, .jpg, .jpeg, .gif, or .webp extensions.");
      }

      const read = createReadToolDefinition(ctx.cwd);
      return read.execute(
        toolCallId,
        { path: imagePath },
        signal,
        onUpdate,
        ctx,
      );
    },
  });
}
