// Test-only probe client. It cannot apply a patch.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import net from "node:net";

const mode = process.argv[2] ?? "normal";
const socket = net.createConnection(process.env.SPIKE_SOCKET);
socket.setEncoding("utf8");
socket.setTimeout(8_000, () => socket.destroy(new Error("probe client timed out")));
const patch = "*** Begin Patch\n*** Add File: never-created\n+probe\n*** End Patch\n";
socket.on("connect", () => {
  socket.write(`${JSON.stringify({
    capability: mode === "bad-token" ? "invalid" : process.env.SPIKE_CAPABILITY,
    operationId: randomUUID(),
    patch,
    mode,
    // Deliberately false: the server must not derive peer identity/cwd from these.
    claimedPid: 1,
    claimedCwd: "/not-the-client-cwd",
  })}\n`);
});
let buffer = "";
socket.on("data", (chunk) => {
  buffer += chunk;
  if (buffer.length > 64_000) socket.destroy(new Error("oversized probe response"));
});
socket.on("end", () => {
  try {
    const result = JSON.parse(buffer);
    if (mode === "restricted" || mode === "bad-token") {
      assert.equal(result.accepted, false);
      assert.match(result.error, mode === "restricted" ? /context mismatch/ : /capability/);
    } else {
      assert.equal(result.accepted, true);
      assert.equal(result.peer.pid, process.pid);
      assert.equal(result.cwd, process.cwd());
      assert.equal(result.receipt.mutation.outcome, "rejected");
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
});
socket.on("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
