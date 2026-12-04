import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const retired = ["src/runtime/private-delivery.ts", "src/proposals/candidate-delivery.ts"];

async function runtimeSources(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await runtimeSources(file));
    else if (/\.(?:ts|js)$/u.test(file) && !/\.(?:d|flow)\.ts$/u.test(file)) files.push(file);
  }
  return files.sort();
}

describe("lab delivery stays outside the runtime", () => {
  it("keeps retired delivery modules out of the runtime", () => {
    for (const file of retired) expect(fs.existsSync(path.join(root, file)), file).toBe(false);
  });

  it("excludes lab code from every runtime source's dependency graph", async () => {
    // The release builder emits every runtime source, not just reachable
    // coordinator modules. Bundle their union without executing or writing it.
    const files = [path.join(root, "index.ts"), ...await runtimeSources(path.join(root, "src"))];
    const result = await build({
      absWorkingDir: root,
      stdin: {
        contents: files.map(file => `import ${JSON.stringify(file)};`).join("\n"),
        resolveDir: root, sourcefile: "runtime-boundary.ts",
      },
      bundle: true, treeShaking: false, write: false, metafile: true,
      platform: "node", format: "esm", packages: "external", logLevel: "silent",
    });
    for (const file of Object.keys(result.metafile.inputs)) {
      expect(path.resolve(root, file).startsWith(path.join(root, "tests") + path.sep), file).toBe(false);
    }
    expect(result.outputFiles[0]!.text).not.toContain("lab-receiving-assistant");
    expect(result.outputFiles[0]!.text).not.toContain("pi-workflow-private-candidate-offer-v1");
    expect(result.outputFiles[0]!.text).not.toContain("settlePrivateWorkspace");
    expect(result.outputFiles[0]!.text).not.toContain("pi-workflow-private-settlement-preflight-v1");
  }, 30_000);
});
