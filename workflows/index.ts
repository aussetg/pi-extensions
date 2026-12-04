import fs from "node:fs";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";


/** Tiny source bootstrap. The production runtime is compiled and loaded only
 * for a real session; history renderers load now, so a resumed session never
 * draws workflow entries as raw JSON. */
export default async function workflowsExtension(pi: ExtensionAPI): Promise<void> {
  const load = generationLoader();
  const { registerWorkflowHistoryRenderers } = await load<{
    registerWorkflowHistoryRenderers: (pi: ExtensionAPI) => void;
  }>("src/ui/history-renderers.js");
  registerWorkflowHistoryRenderers(pi);
  // Pi restores enabled/disabled names before session_start. Declare the
  // names now; the real handlers and project-specific schema replace these
  // definitions once the session starts, without changing its tool selection.
  for (const name of ["workflow_draft", "workflow"]) {
    pi.registerTool({
      name, label: name, description: "Workflow runtime has not started.",
      parameters: Type.Object({}, { additionalProperties: false }),
      async execute() { throw new Error("Workflow runtime has not started."); },
    });
  }
  let activation: Promise<void> | undefined;
  pi.on("session_start", (_event, ctx) => {
    activation ??= load<RuntimeModule>("src/extension.js").then(async ({ createWorkflowExtension }) => {
      await createWorkflowExtension(pi, ctx);
    });
    return activation;
  });
}

type RuntimeModule = {
  createWorkflowExtension: (
    pi: ExtensionAPI,
    ctx: import("@earendil-works/pi-coding-agent").ExtensionContext,
  ) => Promise<void>;
};

/** Imports modules of one compiled runtime generation, resolved once per
 * extension load, so renderers and runtime share module instances. A
 * concurrent rebuild only changes the pointer for a later load. */
function generationLoader() {
  let generation: Promise<{ root: URL; version: string }> | undefined;
  return async <T>(module: string): Promise<T> => {
    generation ??= (async () => {
      const root = pathToFileURL(`${await fs.promises.realpath(new URL("./dist", import.meta.url))}/`);
      const manifest = JSON.parse(await fs.promises.readFile(new URL("runtime.json", root), "utf8")) as { version?: unknown };
      if (typeof manifest.version !== "string" || !/^[a-f0-9]{32}$/u.test(manifest.version)) {
        throw new Error("Compiled workflow runtime manifest is invalid; run npm run build");
      }
      return { root, version: manifest.version };
    })();
    const { root, version } = await generation;
    return await import(`${new URL(module, root).href}?v=${version}`) as T;
  };
}
