import type fs from "node:fs";
import { spawn } from "node:child_process";

const OUTPUT_BYTES = 16_384;
const DEADLINE_MS = 15_000;

/** Runs the verified `workflow-private-quota` program with the held root on
 * fd 3 and returns its stdout. Asynchronous: the owner's event loop keeps
 * relaying mailboxes, inference and drains while a quota ioctl runs. */
export function runPrivateQuotaProgram(program: string, argv: readonly string[],
  root: fs.promises.FileHandle): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, argv, {
      stdio: ["ignore", "pipe", "pipe", root.fd],
      env: { PATH: "/usr/bin", LANG: "C.UTF-8" },
    });
    let stdout = "", stderr = "", refused: string | undefined;
    const refuse = (reason: string) => { refused ??= reason; child.kill("SIGKILL"); };
    const timer = setTimeout(() => refuse(`no answer within ${DEADLINE_MS} ms`), DEADLINE_MS);
    child.stdout!.on("data", bytes => {
      stdout += String(bytes);
      if (stdout.length > OUTPUT_BYTES) refuse("stdout exceeds its bound");
    });
    child.stderr!.on("data", bytes => {
      stderr += String(bytes);
      if (stderr.length > OUTPUT_BYTES) refuse("stderr exceeds its bound");
    });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0 && !refused) return resolve(stdout);
      reject(new Error(`${argv.slice(0, 2).join(" ")} failed (${refused ?? signal ?? `exit ${code}`}): `
        + `${stdout.trim()} ${stderr.trim()}`.slice(0, 2048)));
    });
  });
}
