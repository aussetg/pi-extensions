import crypto from "node:crypto";
import type { WorkflowRunDatabase } from "../persistence/run-database.js";
import type { WorkflowSemanticRunOutcome } from "./semantic-engine.js";

/**
 * Graceful stop inside private control, the same path an ordinary coordinator
 * takes: commit a stop control request in the run database, then abort the
 * engine, which sees `stopped` and unwinds its lanes. The owner delivers the
 * request; nothing here grants or releases physical custody.
 */
export function privateStopControl(database: WorkflowRunDatabase) {
  const controller = new AbortController();
  let requested = false;
  return {
    signal: controller.signal,
    stop(): void {
      if (requested) return;
      requested = true;
      const requestId = `request_${crypto.randomBytes(16).toString("hex")}`, at = new Date().toISOString();
      try {
        database.enqueueControlRequest({ requestId, runId: database.readRun().runId, kind: "stop",
          actor: "human:private-run-stop", status: "pending", requestedAt: at });
        // A run that already ended rejects the request; its outcome stands.
        database.processControlRequest(requestId, at);
      } finally { controller.abort(new Error("Workflow stop requested")); }
    },
    async run(execute: () => Promise<WorkflowSemanticRunOutcome>): Promise<WorkflowSemanticRunOutcome> {
      try { return await execute(); }
      catch (error) {
        // A stop committed before the engine started leaves nothing to unwind.
        const current = database.readRun();
        if (!requested || current.status !== "stopped") throw error;
        return { status: "stopped", failure: current.reason ?? { code: "stop", summary: "Workflow stopped" } };
      }
    },
  };
}
