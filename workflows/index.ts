import fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const RUNTIME_MODULE = "./dist/src/extension.js";
const RUNTIME_MANIFEST = new URL("./dist/runtime.json", import.meta.url);

/** Tiny source bootstrap. The production runtime is compiled and loaded only for a real session. */
export default function workflowsExtension(pi: ExtensionAPI): void {
  let activation: Promise<void> | undefined;
  pi.on("session_start", (_event, ctx) => {
    activation ??= loadRuntime().then(async ({ createWorkflowExtension }) => {
      await createWorkflowExtension(pi, ctx);
    });
    return activation;
  });
}

async function loadRuntime(): Promise<{
  createWorkflowExtension: (
    pi: ExtensionAPI,
    ctx: import("@earendil-works/pi-coding-agent").ExtensionContext,
  ) => Promise<void>;
}> {
  const source = await fs.promises.readFile(RUNTIME_MANIFEST, "utf8");
  const manifest = JSON.parse(source) as { version?: unknown };
  if (typeof manifest.version !== "string"
    || !/^[a-f0-9]{32}$/u.test(manifest.version)) {
    throw new Error("Compiled workflow runtime manifest is invalid; run npm run build");
  }
  return await import(`${RUNTIME_MODULE}?v=${manifest.version}`);
}
