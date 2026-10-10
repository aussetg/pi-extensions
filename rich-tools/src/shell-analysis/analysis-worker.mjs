import {
  analyzeShellCommand,
  conservativeShellAnalysis,
} from "./analyze.ts";
import { shellAnalysisEventCwds } from "./normalize.ts";

let queue = Promise.resolve();

process.on("message", (message) => {
  queue = queue.then(
    () => handleRequest(message),
    () => handleRequest(message),
  );
});

process.on("disconnect", () => process.exit(0));

function handleRequest(message) {
  const id = message && typeof message === "object" ? message.id : undefined;
  const jobs = message && typeof message === "object" ? message.jobs : undefined;
  if (typeof id !== "number" || !Array.isArray(jobs)) return;

  try {
    const analyses = jobs.map((job) => {
      if (
        !job ||
        typeof job !== "object" ||
        typeof job.command !== "string" ||
        !job.options ||
        typeof job.options !== "object"
      ) {
        return conservativeShellAnalysis("");
      }
      return analyzeShellCommand(job.command, job.options);
    });
    process.send?.({ id, analyses, eventCwds: analyses.map(shellAnalysisEventCwds) });
  } catch (error) {
    process.send?.({
      id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
