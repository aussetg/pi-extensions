import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { PinentryDialog } from "../src/pinentry/dialog.ts";
import { serveAssuan } from "../src/pinentry/session.ts";

const exec = promisify(execFile);
const wrapper = fileURLToPath(new URL("../bin/pinentry-pi", import.meta.url));

/** A socket whose requests `ask` answers, as a Pi session has one. */
async function listen(t, ask) {
  // Short: a Unix socket path holds 107 bytes.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pin-"));
  const socket = path.join(root, "s");
  const server = net.createServer((connection) => serveAssuan(connection, ask));
  await new Promise((resolve) => server.listen(socket, resolve));
  t.after(async () => { server.close(); await fs.rm(root, { recursive: true, force: true }); });
  return { root, socket };
}

async function talk(socket, lines) {
  const client = net.connect(socket);
  let output = "";
  client.on("data", (data) => { output += data; });
  client.write(`${lines.join("\n")}\nBYE\n`);
  await new Promise((resolve) => client.on("close", resolve));
  return output.trimEnd().split("\n").slice(1, -1);
}

test("the Assuan session decodes texts, escapes the secret and refuses what it lacks", async (t) => {
  const requests = [];
  const answers = ["50% é\n", undefined, true];
  const { socket } = await listen(t, async ({ signal: _signal, ...request }) => { requests.push(request); return answers.shift(); });
  assert.deepEqual(await talk(socket, [
    "OPTION pinentry-user-data=pi:/s:abc", "OPTION owner=42/1000 host", "SETDESC Unlock\x1f: caf%C3%A9 é%0A100%25%1B[31m",
    "SETPROMPT PIN:", "SETERROR Bad PIN", "GETPIN", "GETPIN", "CONFIRM", "SETREPEAT x", "WHAT", "GETINFO flavor",
  ]), [
    "OK", "OK", "OK", "OK", "OK", "D 50%25 é%0A", "OK", "ERR 83886179 Operation cancelled <Pinentry>", "OK",
    "ERR 83886149 Not implemented <Pinentry>", "ERR 83886355 Unknown IPC command <Pinentry>", "D pi", "OK",
  ]);
  assert.deepEqual(requests[0], {
    kind: "secret", description: "Unlock: café é\n100%[31m", prompt: "PIN", error: "Bad PIN", userData: "pi:/s:abc", pid: 42,
  });
  assert.equal(requests[1].error, "", "an error is shown once");
  assert.equal(requests[2].kind, "confirm");
});

test("a real gpg-agent signs, cancels, asks again after a bad passphrase, and hangs up", { timeout: 60_000 }, async (t) => {
  let answer;
  const requests = [];
  const { root, socket } = await listen(t, (request) => { requests.push(request); return answer(request); });
  const env = { ...process.env, GNUPGHOME: path.join(root, "g"), PINENTRY_USER_DATA: `pi:${socket}:Y2FsbA` };
  await fs.mkdir(env.GNUPGHOME, { mode: 0o700 });
  await fs.writeFile(path.join(env.GNUPGHOME, "gpg-agent.conf"), `pinentry-program ${wrapper}\n`);
  t.after(() => exec("gpgconf", ["--kill", "all"], { env }));
  await exec("gpg", ["-q", "--batch", "--pinentry-mode", "loopback", "--passphrase", "secret", "--quick-gen-key", "T <t@t>", "ed25519", "sign", "never"], { env });
  await fs.writeFile(path.join(root, "m"), "text");
  const args = ["--batch", "--yes", "-bao", path.join(root, "m.asc"), path.join(root, "m")];
  const forget = () => exec("gpgconf", ["--kill", "gpg-agent"], { env });

  await forget();
  const secrets = ["wrong", "secret"];
  answer = async () => secrets.shift();
  await exec("gpg", args, { env });
  await exec("gpg", ["--verify", path.join(root, "m.asc"), path.join(root, "m")], { env });
  assert.match(requests[0].description, /unlock the OpenPGP secret key/);
  assert.equal(requests[0].userData, env.PINENTRY_USER_DATA);
  assert(requests[0].pid > 0);
  assert.match(requests[1].error, /Bad Passphrase/i);

  await forget();
  answer = async () => undefined;
  await assert.rejects(exec("gpg", args, { env }), /signing failed: Operation cancelled/);

  await forget();
  const asked = Promise.withResolvers(), gone = Promise.withResolvers();
  answer = (request) => {
    asked.resolve();
    return new Promise((resolve) => request.signal.addEventListener("abort", () => { gone.resolve(); resolve(undefined); }));
  };
  const killed = spawn("gpg", args, { env, stdio: "ignore" });
  await asked.promise;
  killed.kill();
  await gone.promise;
});

test("the wrapper falls back to the desktop prompt", async () => {
  const text = await fs.readFile(wrapper, "utf8");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pin-"));
  const copy = path.join(root, "w");
  await fs.writeFile(copy, text.replace("/usr/bin/pinentry-gnome3", "/usr/bin/echo desktop"), { mode: 0o755 });
  for (const data of ["", "other", `pi:${root}/missing:x`]) {
    const { stdout } = await exec(copy, ["--display", ":1"], { env: { ...process.env, PINENTRY_USER_DATA: data } });
    assert.equal(stdout, "desktop --display :1\n", data);
  }
  await fs.rm(root, { recursive: true });
});

function dialog(request = {}, lastTypedAt = 0) {
  const answers = [];
  const view = new PinentryDialog({
    request: { kind: "secret", description: "Unlock the card\nRemaining attempts: 2", prompt: "PIN", error: "", ...request },
    caller: "git commit in ~/x", lastTypedAt, tui: { requestRender() {} },
    theme: { fg: (_color, text) => text, bold: (text) => text },
    keybindings: { matches: (data, id) => data === { "tui.select.cancel": "\x1b", "tui.select.confirm": "\r" }[id] },
    done: (answer) => answers.push(answer),
  });
  return { view, answers, type: (text) => { for (const key of text) view.handleInput(key); }, text: () => view.render(60).join("\n") };
}

test("the dialog never shows the PIN and ignores an empty one", () => {
  const { answers, type, text } = dialog({ error: "Bad PIN" });
  type("\r");
  assert.deepEqual(answers, []);
  type("12\x7f345");
  assert.match(text(), /git commit in ~\/x[^]*Remaining attempts: 2[^]*Bad PIN[^]*••••/);
  assert.doesNotMatch(text(), /[1345]{2}|•{5}/);
  type("\r");
  assert.deepEqual(answers, ["1345"]);
});

test("keys typed when the prompt opens are not taken for a PIN", async () => {
  const { answers, type, text } = dialog({}, Date.now());
  type("the rest\r");
  assert.deepEqual(answers, []);
  assert.match(text(), /keys are ignored until you pause/);
  await sleep(1_100);
  type("123456\r");
  assert.deepEqual(answers, ["123456"]);
  const cancelled = dialog({}, Date.now());
  cancelled.type("\x1b");
  assert.deepEqual(cancelled.answers, [undefined]);
});
