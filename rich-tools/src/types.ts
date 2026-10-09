// Types used for tool progress, application, and result reporting.
import type { PatchMutationResult, PatchOperationReceipt } from "./patch-operation-contract.ts";

export type ApplyPatchOpType = "create_file" | "update_file" | "delete_file";

export interface ApplyPatchOperation {
  type: ApplyPatchOpType;
  path: string;
  /**
   * Internal apply_patch section body, not a full *** Begin/End Patch envelope.
   * - create_file: Add File body; every content line starts with '+'
   * - update_file: Update File hunks; @@ sections with +/-/space lines
   */
  diff?: string;
  /** update_file only, instead of diff: exact replacements planned like the edit tool. */
  edits?: import("./edit-plan.ts").EditEntry[];
  /** Optional move target, equivalent to the `*** Move to:` subheader. */
  move_path?: string;
}

export type ApplyPatchFileChange =
  | {
      type: "add";
      content: string;
    }
  | {
      type: "delete";
      content: string;
    }
  | {
      type: "update";
      unifiedDiff: string;
      movePath?: string;
    };

export interface ApplyPatchResultEntry {
  type: ApplyPatchOpType;
  path: string;
  /** Source of a move; path is its destination. Independent of optional diffs. */
  originalPath?: string;
  status: "completed" | "failed";
  output?: string;
  change?: ApplyPatchFileChange;
  firstChangedLine?: number;
}

export type ApplyPatchDetails =
  | {
      stage: "progress";
      message: string;
      previewPath?: string;
      previewDiff?: string;
    }
  | {
      stage: "done";
      fuzz: number;
      results: ApplyPatchResultEntry[];
      warnings?: string[];
      /** Optional for historical results. Does not claim feedback completion. */
      mutation?: Omit<PatchMutationResult, "results">;
      feedback?: import("./patch-feedback.ts").PatchFeedbackResult;
      interruptedBy?: PatchOperationReceipt["interruptedBy"];
    };

export interface LineReplacement {
  oldStart: number;
  oldLines: string[];
  newLines: string[];
}
