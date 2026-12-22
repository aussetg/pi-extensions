import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const INSTALLED_RELEASES = "/usr/lib/pi-workflows/releases";

/** Tiny source bootstrap. The production runtime is compiled and loaded only
 * for a real session; history renderers load now, so a resumed session never
 * draws workflow entries as raw JSON. A build that is not sealed cannot run
 * anything, so it adds nothing else: no tools, prompt lines, commands or polling. */
export default async function workflowsExtension(pi: ExtensionAPI, releases = INSTALLED_RELEASES): Promise<void> {
  const { load, sealed } = generationLoader(releases);
  const { registerWorkflowHistoryRenderers } = await load<{
    registerWorkflowHistoryRenderers: (pi: ExtensionAPI) => void;
  }>("src/ui/history-renderers.js");
  registerWorkflowHistoryRenderers(pi);
  if (!await sealed()) return;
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
function generationLoader(releases: string) {
  let generation: Promise<{ root: URL; version: string }> | undefined;
  const resolve = () => generation ??= (async () => {
    const root = pathToFileURL(`${await fs.promises.realpath(new URL("./dist", import.meta.url))}/`);
    const manifest = JSON.parse(await fs.promises.readFile(new URL("runtime.json", root), "utf8")) as { version?: unknown };
    if (typeof manifest.version !== "string" || !/^[a-f0-9]{32}$/u.test(manifest.version)) {
      throw new Error("Compiled workflow runtime manifest is invalid; run npm run build");
    }
    return { root, version: manifest.version };
  })();
  return {
    async load<T>(module: string): Promise<T> {
      const { root, version } = await resolve();
      return await import(`${new URL(module, root).href}?v=${version}`) as T;
    },
    /** Whether this exact build is installed. Releases are root-owned
     * directories named after their hash; which one is active is root-private. */
    async sealed(): Promise<boolean> {
      const { root } = await resolve();
      const { releaseHash } = JSON.parse(await fs.promises.readFile(new URL("release.json", root), "utf8")) as { releaseHash?: unknown };
      if (typeof releaseHash !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(releaseHash)) {
        throw new Error("Compiled workflow release manifest is invalid; run npm run build");
      }
      return fs.existsSync(path.join(releases, releaseHash.slice("sha256:".length)));
    },
  };
}
