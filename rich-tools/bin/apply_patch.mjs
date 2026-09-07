#!/usr/bin/node
import net from "node:net";
import { randomUUID } from "node:crypto";
import {
  VERSION, MAX_PATCH_BYTES, MAX_RESPONSE_BYTES, MAX_FRAME_BYTES,
  SOCKET_ENV, CAPABILITY_ENV, parseRequest,
} from "../src/patch-bridge/protocol.mjs";

// write()'s callback handles broken stdout pipes; the accompanying stream error
// must not become an uncaught exception after a mutation has already committed.
process.stdout.on("error", () => {});

async function readPatch(args) {
  if (args.length > 1) throw new Error("Usage: apply_patch 'PATCH' or apply_patch < patch-file");
  if (args.length === 1) return args[0];
  if (process.stdin.isTTY) throw new Error("Supply a patch argument or pipe a patch to stdin.");
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_PATCH_BYTES) throw new Error(`Patch exceeds ${MAX_PATCH_BYTES} bytes.`);
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

async function main() {
  if (process.argv[2] === "--help" && process.argv.length === 3) {
    console.log("Usage: apply_patch 'PATCH'\n       apply_patch < patch-file\nRequires an active Pi --patch-bridge invocation. No standalone writes or automatic retries.");
    return 0;
  }
  const socketPath = process.env[SOCKET_ENV];
  const capability = process.env[CAPABILITY_ENV];
  if (!socketPath || !capability) throw new Error("No active Pi patch bridge. Use Pi --patch-bridge; no files were submitted.");
  const request = parseRequest({
    version: VERSION, capability, requestId: randomUUID(),
    patch: await readPatch(process.argv.slice(2)),
  });
  const frame = `${JSON.stringify(request)}\n`;
  if (Buffer.byteLength(frame) > MAX_FRAME_BYTES) throw new Error("Encoded patch exceeds bridge frame limit.");
  const result = await new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const chunks = [];
    let size = 0;
    // Server work has its own shorter deadline. A lost response never triggers
    // resubmission: the user must inspect the recorded outcome/files.
    socket.setTimeout(90_000, () => socket.destroy(new Error("Patch bridge reply timed out")));
    socket.on("connect", () => socket.write(frame));
    socket.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) {
        socket.destroy(new Error("Oversized patch bridge response"));
      } else chunks.push(chunk);
    });
    socket.on("error", reject);
    socket.on("end", () => {
      try {
        const response = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
        if (response.version !== VERSION || typeof response.ok !== "boolean") throw new Error("Invalid bridge response");
        if (!response.ok) throw new Error(response.error);
        if (response.requestId !== request.requestId || ![0, 1].includes(response.exitCode) ||
            typeof response.text !== "string") throw new Error("Mismatched bridge response");
        resolve(response);
      } catch (error) { reject(error); }
    });
  });
  await new Promise((resolve, reject) => {
    process.stdout.write(`${result.text}\n`, (error) => error ? reject(error) : resolve());
  });
  return result.exitCode;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`apply_patch: ${error.message}\nIf submission occurred, the outcome may be recorded in Pi. Inspect it before retrying.`);
  process.exitCode = 2;
} finally {
  // Oversized/invalid stdin need not be drained forever.
  process.stdin.destroy();
}
