// Plain Node client shared by bin/apply_patch.mjs and bin/apply_edit.mjs.
// One request per process; never retries, never writes files itself.
import net from "node:net";
import { randomUUID } from "node:crypto";
import {
  VERSION, MAX_PATCH_BYTES, MAX_RESPONSE_BYTES, MAX_FRAME_BYTES,
  SOCKET_ENV, CAPABILITY_ENV, parseRequest,
} from "./protocol.ts";

async function readInput(name, args, usage) {
  if (args.length > 1) throw new Error(usage);
  if (args.length === 1) return args[0];
  if (process.stdin.isTTY) throw new Error(`Supply ${name === "apply_edit" ? "edit JSON" : "a patch"} as an argument or on stdin.`);
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_PATCH_BYTES) throw new Error(`Input exceeds ${MAX_PATCH_BYTES} bytes.`);
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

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
        if (!response.ok) throw new Error(response.error);
        if (response.requestId !== requestId || ![0, 1].includes(response.exitCode) ||
            typeof response.text !== "string") throw new Error("Mismatched bridge response");
        resolve(response);
      } catch (error) { reject(error); }
    });
  });
}

/** `field` is the request body: "patch" for apply_patch, "edits" for apply_edit. */
export async function runClient({ name, field, usage, help }) {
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
    if (!socketPath || !capability) throw new Error(`No active Pi patch bridge for ${name}; no files were submitted.`);
    const request = parseRequest({
      version: VERSION, capability, requestId: randomUUID(),
      [field]: await readInput(name, process.argv.slice(2), usage),
    });
    const frame = `${JSON.stringify(request)}\n`;
    if (Buffer.byteLength(frame) > MAX_FRAME_BYTES) throw new Error("Encoded request exceeds bridge frame limit.");
    submitted = true;
    const result = await exchange(socketPath, frame, request.requestId);
    await new Promise((resolve, reject) => {
      process.stdout.write(`${result.text}\n`, (error) => error ? reject(error) : resolve());
    });
    process.exitCode = result.exitCode;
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
