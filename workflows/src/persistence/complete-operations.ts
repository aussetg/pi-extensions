import { DEFINITION_LIMITS } from "../definition/limits.js";
import type { WorkflowRunDatabaseReader } from "./run-database.js";
import type { WorkflowOperationRecord } from "./run-database-types.js";

/** Execution/recovery traversal, distinct from the paginated UI overview. */
export function completeWorkflowOperations(
  database: Pick<WorkflowRunDatabaseReader, "listOperations">,
): WorkflowOperationRecord[] {
  const operations: WorkflowOperationRecord[] = [];
  let afterOrdinal = -1;
  for (;;) {
    const page = database.listOperations({ afterOrdinal, limit: 256 });
    operations.push(...page);
    if (operations.length > DEFINITION_LIMITS.semanticOperations) {
      throw new Error("Workflow operation traversal exceeds its admission bound");
    }
    if (page.length < 256) return operations;
    const next = page.at(-1)!.ordinal;
    if (!Number.isSafeInteger(next) || next <= afterOrdinal) {
      throw new Error("Workflow operation traversal did not advance");
    }
    afterOrdinal = next;
  }
}
