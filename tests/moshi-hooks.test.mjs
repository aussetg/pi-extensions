// Run from the extensions directory: node --test tests/moshi-hooks.test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { promisify } from "node:util";
import test from "node:test";

const exec = promisify(execFile);
const extension = new URL("../moshi-hooks.ts", import.meta.url).href;
const shutdownSource = `
const handlers = new Map();
hook({ on(name, handler) { handlers.set(name, handler); } });
const ctx = {
  cwd: "/tmp",
  sessionManager: { getSessionId: () => "shutdown-test", getSessionFile: () => undefined },
};
const started = Date.now();
await handlers.get("session_shutdown")({}, ctx);
console.log(JSON.stringify({ elapsed: Date.now() - started }));
// Match Pi's interactive quit: it does not wait for arbitrary socket work.
process.exit(0);
`;

for (const runtime of ["node", "pi"]) for (const mode of ["ack", "absent", "stalled", "chatty", "disconnect"]) {
  test(`Moshi shutdown delivery (${runtime}): ${mode}`, { timeout: 10_000 }, async (t) => {
    const root = await mkdtemp("/tmp/moshi-shutdown-test-");
    const socketPath = `${root}/daemon.sock`;
    const sockets = new Set();
    const timers = new Set();
    const envelopes = [];
    let acknowledged = false;
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => sockets.delete(socket));
      let data = "";
      socket.on("data", (chunk) => { data += chunk.toString(); });
      socket.on("end", () => {
        envelopes.push(JSON.parse(data));
        if (mode === "ack") {
          timers.add(setTimeout(() => {
            acknowledged = true;
            socket.end('{"ok":true}\n');
          }, 75));
        } else if (mode === "chatty") {
          timers.add(setInterval(() => socket.write("waiting\n"), 20));
        } else if (mode === "disconnect") {
          socket.destroy();
        }
      });
    });
    t.after(async () => {
      for (const timer of timers) clearInterval(timer);
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise((resolve) => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    });
    if (mode !== "absent") await new Promise((resolve) => server.listen(socketPath, resolve));
    const importHook = `import hook from ${JSON.stringify(extension)};\n`;
    let args = ["--input-type=module", "-e", importHook + shutdownSource];
    if (runtime === "pi") {
      // Exercise embedded Bun without invoking a provider or using real sessions.
      await mkdir(`${root}/agent`);
      await writeFile(`${root}/probe.mjs`, importHook +
        `export default function(pi) { pi.on("session_start", async () => { ${shutdownSource} }); }`);
      args = ["--offline", "--no-extensions", "--no-skills", "--no-prompt-templates",
        "--no-themes", "--no-context-files", "--no-approve", "-e", `${root}/probe.mjs`,
        "--no-session", "--mode", "json", "-p", "Never sent: the startup probe exits."];
    }
    const execution = exec(`/usr/bin/${runtime}`, args, {
      // Never pass live bridge credentials or a real Moshi socket into a test.
      cwd: root,
      env: { HOME: root, PATH: "/usr/bin:/bin", MOSHI_SOCKET_PATH: socketPath,
        PI_CODING_AGENT_DIR: `${root}/agent`, PI_OFFLINE: "1", PI_TELEMETRY: "0", TERM: "dumb" },
      timeout: 5_000,
    });
    execution.child.stdin.end();
    const { stdout, stderr } = await execution;
    assert.equal(stderr, "");
    const report = stdout.trim().split("\n").map((line) => JSON.parse(line))
      .find((value) => typeof value.elapsed === "number");
    assert(report, stdout);
    const { elapsed } = report;
    assert(elapsed < 2_500, `shutdown took ${elapsed} ms`);
    if (mode === "absent") {
      assert.deepEqual(envelopes, []);
    } else {
      assert.equal(envelopes.length, 1);
      assert.equal(envelopes[0].type, "session.closed");
      assert.equal(envelopes[0].sessionId, "shutdown-test");
    }
    // Embedded Bun closes this transport when its write side ends. Verify
    // delivery before exit above; only Node leaves it open to drain the ack
    // and exercise the deadline. Do not require a remote ack after close.
    if (runtime === "node") {
      if (mode === "ack") assert.equal(acknowledged, true, "shutdown returned before the daemon ack");
      if (mode === "stalled" || mode === "chatty") assert(elapsed >= 400, `deadline fired too early: ${elapsed} ms`);
    }
  });
}
