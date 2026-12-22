// GPG prompts in Pi. gpg-agent starts bin/pinentry-pi, which relays to this
// session's socket when the command that needs the key came from its Bash.
// PINENTRY_USER_DATA, which gpg hands to the pinentry, says so.
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { holdBashDeadline } from "../rich-tools/bash-timeout.ts";
import { PinentryDialog, promptTitle } from "./dialog.ts";
import { type PinentryRequest, serveAssuan } from "./session.ts";

export interface Pinentry {
  /** Routes the prompts of one Bash call here. Empty outside the TUI: a nested Pi keeps its parent's route. */
  environment(toolCallId: string | undefined): Record<string, string>;
}

export function registerPinentry(pi: ExtensionAPI): Pinentry {
  let socketPath: string | undefined;
  let stop = () => {};

  pi.on("session_start", (_event, ctx) => {
    stop();
    if (ctx.mode !== "tui") return;
    const directory = path.join(process.env.XDG_RUNTIME_DIR ?? os.tmpdir(), "pi-pinentry");
    // A new name each time: closing the server of a reloaded session removes its own file.
    const file = path.join(directory, `${process.pid}-${randomBytes(4).toString("hex")}`);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

    let lastTypedAt = 0;
    const stopListening = ctx.ui.onTerminalInput((data) => {
      if (!/^\x1b\[(<|M|I$|O$)/.test(data)) lastTypedAt = Date.now(); // not the mouse or terminal focus
      return undefined;
    });
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      serveAssuan(socket, (request) => ask(pi, ctx, request, lastTypedAt).finally(() => {
        lastTypedAt = 0; // Those keys were for the prompt, which may come back after a bad PIN.
      }));
    });
    server.on("error", (error) => {
      socketPath = undefined;
      ctx.ui.notify(`GPG prompts stay on the desktop: ${error.message}`, "warning");
    });
    server.listen(file, () => { socketPath = file; });
    stop = () => {
      stop = () => {};
      socketPath = undefined;
      stopListening();
      server.close();
      for (const socket of sockets) socket.destroy();
    };
  });
  pi.on("session_shutdown", () => stop());

  return {
    environment: (toolCallId) => socketPath
      ? { PINENTRY_USER_DATA: `pi:${socketPath}:${Buffer.from(toolCallId ?? "").toString("base64url")}` }
      : {},
  };
}

/** One prompt. The Bash call that waits for it does not run out of time meanwhile. */
async function ask(pi: ExtensionAPI, ctx: ExtensionContext, request: PinentryRequest, lastTypedAt: number) {
  if (request.signal.aborted) return undefined;
  const toolCallId = Buffer.from(request.userData.split(":").at(-1) ?? "", "base64url").toString();
  const release = holdBashDeadline(toolCallId);
  const label = promptTitle(request);
  pi.events.emit("herdr:blocked", { active: true, label });
  try {
    return await ctx.ui.custom<string | true | undefined>((tui, theme, keybindings, done) => {
      request.signal.addEventListener("abort", () => done(undefined), { once: true });
      return new PinentryDialog({ request, caller: callerOf(request.pid), lastTypedAt, tui, theme, keybindings, done });
    }, { blocked: { kind: "auth", message: label } });
  } finally {
    pi.events.emit("herdr:blocked", { active: false });
    release();
  }
}

/** "git commit -m … in ~/project" for the gpg process that git started, else the process itself. */
function callerOf(pid: number | undefined): string | undefined {
  if (!pid) return undefined;
  try {
    let caller = pid;
    // The parent is the second field after the parenthesized name, which may contain anything.
    const parent = Number(fs.readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ")[1]);
    if (path.basename(argumentsOf(parent)[0] ?? "") === "git") caller = parent;
    const command = argumentsOf(caller).map((word) => /\s/.test(word) ? JSON.stringify(word) : word).join(" ").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim().slice(0, 500);
    const cwd = fs.readlinkSync(`/proc/${caller}/cwd`);
    const home = os.homedir();
    return `${command} in ${cwd === home || cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd}`;
  } catch {
    return undefined; // It ended, or belongs to someone else.
  }
}

function argumentsOf(pid: number): string[] {
  return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
}
