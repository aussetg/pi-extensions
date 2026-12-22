import { createTwoFilesPatch } from "@pierre/patches";
import { Type, type Static } from "typebox";
import type { EditEntry } from "./edit-plan.ts";
import { executeEditOperation, type EditOperationResult } from "./edit-operation.ts";
import { discoverPatchFeedback } from "./patch-feedback.ts";
import type { PatchMutationResult, PatchOperationReceipt } from "./patch-operation-contract.ts";

// Exact-match edit tool. Owns Pi's `edit` so entries can replace every
// occurrence and assert a count. It is a thin adapter over the engine it
// shares with apply_edit (edit-operation.ts): planned inside the file queue,
// committed by an atomic compare-and-swap, formatted before the queue is
// released, diagnosed after.

export { generateDiffString, planEdits, type EditEntry, type EditEntryOutcome, type EditPlan } from "./edit-plan.ts";

export interface EditToolDetails {
  /** Pi's numbered diff of the agent's change, before any formatter. */
  diff: string;
  patch: string;
  firstChangedLine?: number;
  replacements: Array<{ count: number; lines: number[] }>;
  mutation: Omit<PatchMutationResult, "results">;
  feedback: Pick<PatchOperationReceipt, "formatting" | "diagnostics">;
  interruptedBy?: PatchOperationReceipt["interruptedBy"];
}

interface EditToolContext {
  cwd?: string;
  isProjectTrusted?(): boolean;
}


const editEntrySchema = Type.Object({
  oldText: Type.String({
    description: "Exact text to replace, matched against the original file. Must be unique unless replaceAll is set.",
  }),
  newText: Type.String({ description: "Replacement text, inserted literally." }),
  replaceAll: Type.Optional(Type.Boolean({
    description: "Replace every non-overlapping occurrence of oldText. Example: {oldText: \"HashMap::new()\", newText: \"HashMap::default()\", replaceAll: true}",
  })),
  expectedCount: Type.Optional(Type.Integer({
    minimum: 1,
    description: "Exact number of occurrences that must exist; the edit fails otherwise. Only values above 1 need replaceAll. Example: {oldText: \"foo(\", newText: \"bar(\", replaceAll: true, expectedCount: 3}",
  })),
});

const editSchema = Type.Object({
  path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
  edits: Type.Array(editEntrySchema, {
    description: "One or more replacements, all matched against the original file. Occurrences of different entries must not overlap. All entries apply or none do.",
  }),
});

/** Without `pi` (tests, embedders) there is no feedback discovery: edits commit unformatted. */
export function createEditToolDefinition(cwd: string, pi?: Parameters<typeof discoverPatchFeedback>[0]) {
  return {
    name: "edit",
    label: "edit",
    description:
      "Edit a single file using exact text replacement. Each edits[].oldText must match exactly once in the original file, " +
      "or expectedCount times with replaceAll: true. Occurrences must not overlap. All edits apply or none do. " +
      "Keep oldText small; merge nearby changes into one entry.",
    promptSnippet: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
    promptGuidelines: [
      "Use edit for precise changes (edits[].oldText must match exactly)",
      "When changing multiple separate locations in one file, use one edit call with multiple entries in edits[] instead of multiple edit calls",
      "Each edits[].oldText is matched against the original file, not after earlier edits are applied. Do not emit overlapping or nested edits. Merge nearby changes into one edit.",
      "Keep edits[].oldText as small as possible while still being unique in the file. Do not pad with large unchanged regions.",
      "To change every occurrence of the same text, use one entry with replaceAll: true and expectedCount set to the count you expect, instead of sed or scripts.",
    ],
    parameters: editSchema,
    constrainedSampling: { type: "json_schema", strict: "prefer" } as const,
    // Normalizes legacy shapes; anything else passes through to schema validation.
    prepareArguments: (input: unknown) => prepareEditArguments(input) as Static<typeof editSchema>,
    async execute(toolCallId: string, input: unknown, signal?: AbortSignal, _onUpdate?: unknown, ctx?: EditToolContext) {
      const { path, edits } = validateEditInput(input);
      const operation = await executeEditOperation({
        cwd: ctx?.cwd || cwd, signal, operationId: toolCallId, files: [{ path, edits }],
        feedback: pi && ctx?.isProjectTrusted ? discoverPatchFeedback(pi, ctx as { isProjectTrusted(): boolean }, toolCallId) : undefined,
      });
      return editToolResult(path, operation);
    },
  };
}

/**
 * Failures are results with isError, not exceptions, so details keep the
 * mutation outcome. Strict diagnostics mark an applied edit as an error.
 */
export function editToolResult(path: string, operation: EditOperationResult) {
  const { mutation, feedback, warnings, interruptedBy } = operation;
  const status = {
    mutation: { outcome: mutation.outcome, ...(mutation.explanation ? { explanation: mutation.explanation } : {}) },
    feedback: { formatting: feedback.formatting, diagnostics: feedback.diagnostics },
    ...(interruptedBy ? { interruptedBy } : {}),
  };
  const file = operation.files[0];
  if (!file) {
    const text = mutation.results[0]?.output ?? mutation.explanation ?? "Edit failed.";
    return { content: [{ type: "text" as const, text: [text, ...warnings].join("\n") }], details: status, isError: true };
  }
  const patch = createTwoFilesPatch(path, path, file.baseContent, file.newContent, undefined, undefined, {
    context: 4,
    headerOptions: { includeIndex: false, includeUnderline: false, includeFileHeaders: true },
  });
  const details: EditToolDetails = {
    ...feedback.details,
    diff: file.diff,
    patch,
    firstChangedLine: file.firstChangedLine,
    replacements: file.entries.map((entry) => ({ count: entry.lines.length, lines: entry.lines })),
    ...status,
  };
  return {
    content: [
      { type: "text" as const, text: [mutation.results[0]!.output!, ...warnings].join("\n") },
      ...(feedback.content ?? []),
    ],
    details,
    isError: feedback.strictError === true,
  };
}

// ---------------------------------------------------------------------------
// Arguments.

export function prepareEditArguments(input: unknown): unknown {
  if (!isObject(input)) return input;
  const args = input;
  // Some models send edits as a JSON string or as a single object.
  if (typeof args.edits === "string") {
    try {
      const parsed: unknown = JSON.parse(args.edits);
      if (Array.isArray(parsed)) args.edits = parsed;
      else if (isSingleEdit(parsed)) args.edits = [parsed];
    } catch {}
  } else if (isSingleEdit(args.edits)) {
    args.edits = [args.edits];
  }
  // Legacy top-level oldText/newText.
  if (typeof args.oldText !== "string" || typeof args.newText !== "string") return args;
  const { oldText, newText, ...rest } = args;
  const edits = Array.isArray(args.edits) ? [...args.edits] : [];
  edits.push({ oldText, newText });
  return { ...rest, edits };
}

function validateEditInput(input: unknown): { path: string; edits: EditEntry[] } {
  if (!isObject(input) || typeof input.path !== "string") throw new Error("Edit tool input is invalid. path is required.");
  if (!Array.isArray(input.edits) || input.edits.length === 0) {
    throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
  }
  const edits = input.edits.map((entry, index): EditEntry => {
    if (!isObject(entry) || typeof entry.oldText !== "string" || typeof entry.newText !== "string") {
      throw new Error(`Edit tool input is invalid. edits[${index}] needs string oldText and newText.`);
    }
    return {
      oldText: entry.oldText,
      newText: entry.newText,
      replaceAll: entry.replaceAll === true,
      expectedCount: typeof entry.expectedCount === "number" ? entry.expectedCount : undefined,
    };
  });
  return { path: input.path, edits };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSingleEdit(value: unknown): value is EditEntry {
  return isObject(value) && typeof value.oldText === "string" && typeof value.newText === "string";
}
