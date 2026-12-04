import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("native parser safety (unprivileged lab only)", () => {
  it.each(["physical-exec-parser", "physical-request-guard", "private-sdk-filter", "immutable-path-absence"])(
    "%s rejects malformed input without memory errors",
    async name => {
      expect(process.geteuid?.()).not.toBe(0);
      const root = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), "workflow-parser-test-"),
      );
      const binary = path.join(root, name);
      const source = fileURLToPath(new URL(`native/${name}.c`, import.meta.url));
      // Do not execute the production main. Harnesses call parsers or the
      // request guard with anonymous sockets/pipes; no physical adapters.
      const compile = spawnSync("gcc", [
        "-std=gnu11", "-g", "-O1",
        "-fsanitize=address,undefined,bounds", "-fno-sanitize-recover=all",
        "-fno-omit-frame-pointer", source, "-o", binary,
        ...(["physical-exec-parser", "physical-request-guard", "immutable-path-absence"].includes(name) ? ["-lcrypto"] : []),
      ], { encoding: "utf8", timeout: 45_000, maxBuffer: 1024 * 1024 });
      expect(compile.error, compile.stderr).toBeUndefined();
      expect(compile.status, compile.stderr).toBe(0);
      const result = spawnSync(binary, [], {
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
        env: {
          ...process.env,
          ASAN_OPTIONS: "detect_leaks=1:abort_on_error=1",
          UBSAN_OPTIONS: "halt_on_error=1:print_stacktrace=1",
        },
      });
      expect(result.error, result.stderr).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("cases passed");
      // A failure retains its harness and diagnostic artifacts for inspection.
      await fs.promises.rm(root, { recursive: true });
    },
    60_000,
  );
});
