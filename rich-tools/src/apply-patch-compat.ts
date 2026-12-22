import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ApplyPatchOperation } from "./types.ts";
import { normalizeLineEndings } from "./util.ts";

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
const ALLOWED_OPERATION_KEYS = new Set(["type", "path", "diff", "move_path"]);

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !value.includes("\n") &&
    !value.includes("\r")
  );
}

function normalizedOperation(value: unknown): ApplyPatchOperation | undefined {
  if (!isObject(value)) return undefined;
  if (Object.keys(value).some((key) => !ALLOWED_OPERATION_KEYS.has(key))) return undefined;
  if (!validPath(value.path)) return undefined;
  if (value.diff !== undefined && typeof value.diff !== "string") return undefined;
  if (value.move_path !== undefined && !validPath(value.move_path)) return undefined;

  if (value.type === "create_file") {
    return {
      type: "create_file",
      path: value.path,
      ...(typeof value.diff === "string" ? { diff: value.diff } : {}),
    };
  }
  if (value.type === "update_file") {
    return {
      type: "update_file",
      path: value.path,
      ...(typeof value.diff === "string" ? { diff: value.diff } : {}),
      ...(typeof value.move_path === "string" ? { move_path: value.move_path } : {}),
    };
  }
  if (value.type === "delete_file") return { type: "delete_file", path: value.path };
  return undefined;
}

function operationArray(value: unknown): ApplyPatchOperation[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const operations = value.map(normalizedOperation);
  return operations.every(
    (operation): operation is ApplyPatchOperation => operation !== undefined,
  )
    ? operations
    : undefined;
}

function appendBody(lines: string[], diff: string | undefined, emptyLine = false): void {
  const body = normalizeLineEndings(diff ?? "").replace(/\n+$/, "");
  if (body) lines.push(body);
  else if (emptyLine) lines.push("+");
}

/** Convert the retired operations[] call shape into the public patch envelope. */
export function serializeApplyPatchOperations(value: unknown): string | undefined {
  const operations = operationArray(value);
  if (!operations) return undefined;

  const lines = [BEGIN];
  for (const operation of operations) {
    if (operation.type === "create_file") {
      lines.push(`*** Add File: ${operation.path}`);
      appendBody(lines, operation.diff, true);
    } else if (operation.type === "update_file") {
      lines.push(`*** Update File: ${operation.path}`);
      if (operation.move_path) lines.push(`*** Move to: ${operation.move_path}`);
      appendBody(lines, operation.diff);
    } else {
      lines.push(`*** Delete File: ${operation.path}`);
    }
  }
  lines.push(END);
  return `${lines.join("\n")}\n`;
}

function operationsFromString(value: string): unknown {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed
      : isObject(parsed)
        ? parsed.operations
        : undefined;
  } catch {
    return undefined;
  }
}

/** Normalize current and persisted calls to the grammar tool's one-string schema. */
export function prepareApplyPatchToolArguments(input: unknown): unknown {
  if (typeof input === "string") return { patch: input };
  if (!isObject(input)) return input;
  const patchArgument =
    typeof input.patch === "string"
      ? input.patch
      : typeof input.patchText === "string"
        ? input.patchText
        : undefined;
  if (patchArgument !== undefined) {
    return Object.keys(input).every((key) => key === "patch" || key === "patchText")
      ? { patch: patchArgument }
      : input;
  }
  if (Object.keys(input).some((key) => key !== "operations")) return input;

  const operations =
    typeof input.operations === "string"
      ? operationsFromString(input.operations)
      : input.operations;
  const patch = serializeApplyPatchOperations(operations);
  return patch ? { patch } : input;
}

export function normalizeApplyPatchReplayMessages<T>(messages: readonly T[]): T[] | undefined {
  let changed = false;
  const normalized = messages.map((message) => {
    if (!isObject(message) || message.role !== "assistant" || !Array.isArray(message.content)) {
      return message;
    }

    let contentChanged = false;
    const content = message.content.map((block) => {
      if (!isObject(block) || block.type !== "toolCall" || block.name !== "apply_patch") {
        return block;
      }

      const next = { ...block };
      if (typeof block.id === "string") {
        const [callId, itemId] = block.id.split("|");
        if (callId && itemId?.startsWith("fc_")) {
          // Pi is about to reserialize this old function call as a custom call.
          // Keep call_id but omit the incompatible provider item ID.
          next.id = callId;
        }
      }
      if (!(isObject(block.arguments) && typeof block.arguments.patch === "string")) {
        const arguments_ = prepareApplyPatchToolArguments(block.arguments);
        if (isObject(arguments_) && typeof arguments_.patch === "string") {
          next.arguments = arguments_;
        } else {
          // Failed historical calls can contain malformed argument objects.
          // The Responses API accepts their original JSON as replay-only custom input.
          next.arguments = {
            patch: JSON.stringify(block.arguments) ?? String(block.arguments),
          };
        }
      }

      if (next.id === block.id && next.arguments === block.arguments) return block;
      contentChanged = true;
      return next;
    });

    if (!contentChanged) return message;
    changed = true;
    return { ...message, content } as T;
  });
  return changed ? normalized : undefined;
}

export function registerApplyPatchCompatibility(pi: ExtensionAPI): void {
  pi.on("context", (event, ctx) => {
    if (
      !ctx.model?.compat || !("supportsOpenAIGrammarTools" in ctx.model.compat) ||
      ctx.model.compat.supportsOpenAIGrammarTools !== true ||
      !pi.getActiveTools().includes("apply_patch")
    ) {
      return undefined;
    }
    const messages = normalizeApplyPatchReplayMessages(event.messages);
    return messages ? { messages } : undefined;
  });
}
