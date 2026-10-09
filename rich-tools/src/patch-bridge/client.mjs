// Plain Node client shared by bin/apply_patch.mjs and bin/apply_edit.mjs:
// send the input, print the reply, exit with its status. Pi checks the input,
// so the client cannot disagree with a reloaded server about what is valid.
// One request per process; never retries, never writes files itself.
import net from "node:net";
import { randomUUID } from "node:crypto";
import {
  VERSION, MAX_PATCH_BYTES, MAX_RESPONSE_BYTES, MAX_FRAME_BYTES, SOCKET_ENV, CAPABILITY_ENV,
} from "./protocol.ts";

async function readInput(args, usage) {
  if (args.length > 1) throw new Error(usage);
  if (args.length === 1) return args[0];
  if (process.stdin.isTTY) throw new Error(usage);
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_PATCH_BYTES) throw new Error(`Input exceeds ${MAX_PATCH_BYTES} bytes.`);
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

/** Resolves with Pi's reply, including refusals; rejects only when the reply is lost. */
function exchange(socketPath, frame, requestId) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const chunks = [];
    let size = 0;
    // Server work has its own shorter deadline. A lost response never triggers
    // resubmission: the user must inspect the recorded outcome/files.
    socket.setTimeout(90_000, () => socket.destroy(new Error("Patch bridge reply timed out")));
    socket.on("connect", () => socket.write(frame));
    socket.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) socket.destroy(new Error("Oversized patch bridge response"));
      else chunks.push(chunk);
    });
    socket.on("error", reject);
    socket.on("end", () => {
      try {
        const response = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
        if (response.version !== VERSION || typeof response.ok !== "boolean") throw new Error("Invalid bridge response");
        if (!response.ok ? typeof response.error !== "string"
          : response.requestId !== requestId || ![0, 1].includes(response.exitCode) || typeof response.text !== "string") {
          throw new Error("Mismatched bridge response");
        }
        resolve(response);
      } catch (error) { reject(error); }
    });
  });
}

export async function runClient({ name, usage, help }) {
  // write()'s callback handles broken stdout pipes; the accompanying stream error
  // must not become an uncaught exception after a mutation has already committed.
  process.stdout.on("error", () => {});
  let submitted = false;
  try {
    if (process.argv[2] === "--help" && process.argv.length === 3) {
      console.log(help);
      return;
    }
    const socketPath = process.env[SOCKET_ENV];
    const capability = process.env[CAPABILITY_ENV];
    if (!socketPath || !capability) throw new Error(`No active Pi patch bridge for ${name}.`);
    const requestId = randomUUID();
    const input = await readInput(process.argv.slice(2), usage);
    if (!input.length) throw new Error(usage);
    const frame = `${JSON.stringify({ version: VERSION, capability, requestId, tool: name, input })}\n`;
    if (Buffer.byteLength(frame) > MAX_FRAME_BYTES) throw new Error("Encoded request exceeds bridge frame limit.");
    submitted = true;
    const response = await exchange(socketPath, frame, requestId);
    if (!response.ok) {
      console.error(`${name}: ${response.error}\nPi refused the request before running it; no files were changed.`);
      process.exitCode = 2;
      return;
    }
    await new Promise((resolve, reject) => {
      process.stdout.write(`${response.text}\n`, (error) => error ? reject(error) : resolve());
    });
    process.exitCode = response.exitCode;
  } catch (error) {
    console.error(submitted
      ? `${name}: ${error.message}\nThe request was submitted; its outcome may be recorded in Pi. Inspect it before retrying.`
      : `${name}: ${error.message}\nNothing was submitted; no files were changed.`);
    process.exitCode = 2;
  } finally {
    // Oversized/invalid stdin need not be drained forever.
    process.stdin.destroy();
  }
}
