import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBashTool } from "@earendil-works/pi-coding-agent";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map(root => fs.promises.rm(root, { recursive: true, force: true })));
});

describe("SDK Bash output scratch contract", () => {
  it.each([
    ["bytes", "x", 65_536],
    ["lines", "line\n", 2_501],
  ] as const)("preserves complete %s-limited output in TMPDIR", async (kind, text, count) => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sdk-bash-output-"));
    roots.push(root);
    vi.stubEnv("TMPDIR", root);
    const tool = createBashTool(root);
    const script = `process.stdout.write(${JSON.stringify(text)}.repeat(${count}))`;
    const result = await tool.execute("spill", {
      command: `/usr/bin/node -e '${script}'`, timeout: 5,
    });
    expect(result.details?.truncation).toMatchObject({ truncated: true, truncatedBy: kind });
    const file = result.details?.fullOutputPath;
    expect(file).toBeTypeOf("string");
    expect(path.dirname(file!)).toBe(root);
    expect(fs.readFileSync(file!, "utf8")).toBe(text.repeat(count));
    expect(fs.statSync(file!).mode & 0o7777).toBe(0o600);
  });
});
