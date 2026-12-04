import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("preserves project permissions without widening private storage custody", async () => {
  expect(process.geteuid?.()).toBe(1000);
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-directory-custody-"));
  const binary = path.join(root, "directory-custody");
  const compile = spawnSync("gcc", [
    "-std=gnu11", "-g", "-O1", "-Wno-unused-function",
    "-fsanitize=address,undefined,bounds", "-fno-sanitize-recover=all",
    "-fno-omit-frame-pointer",
    fileURLToPath(new URL("native/private-directory-custody.c", import.meta.url)),
    "-o", binary,
  ], { encoding: "utf8", timeout: 45_000 });
  expect(compile.error, compile.stderr).toBeUndefined();
  expect(compile.status, compile.stderr).toBe(0);
  const directory = path.join(root, "directory");
  await fs.promises.mkdir(directory, { mode: 0o700 });
  const held = await fs.promises.open(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  const check = (kind: "project" | "private", descriptor: number, accepted: boolean) => {
    const result = spawnSync(binary, [kind], {
      encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe", descriptor],
      env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1:abort_on_error=1",
        UBSAN_OPTIONS: "halt_on_error=1:print_stacktrace=1" },
    });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, result.stderr).toBe(accepted ? 0 : 64);
    if (accepted) expect(result.stdout).toContain("descriptor accepted");
    else expect(result.stderr).toContain(kind === "project"
      ? "Private project tree custody refused" : "Private storage directory custody refused");
  };
  try {
    for (const mode of [0o700, 0o750, 0o755, 0o555, 0o777]) {
      await held.chmod(mode);
      check("project", held.fd, true);
      check("private", held.fd, mode === 0o700);
    }
    for (const mode of [0o600, 0o300, 0o1777, 0o2700, 0o4755]) {
      await held.chmod(mode);
      check("project", held.fd, false);
      check("private", held.fd, false);
    }
    const file = await fs.promises.open(path.join(root, "not-directory"), "wx", 0o700);
    try { check("project", file.fd, false); check("private", file.fd, false); }
    finally { await file.close(); }
  } finally { await held.chmod(0o700); await held.close(); }
  await fs.promises.rm(root, { recursive: true });
}, 60_000);
