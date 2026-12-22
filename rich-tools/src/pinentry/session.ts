// The pinentry side of the Assuan protocol, for one gpg-agent connection.
// Secrets only pass through: nothing here logs, stores or throws them.
import type { Socket } from "node:net";

export interface PinentryRequest {
  kind: "secret" | "confirm" | "message";
  description: string;
  /** The label of the input: "PIN", "Passphrase". */
  prompt: string;
  /** Why gpg-agent asks again, such as a bad PIN. */
  error: string;
  /** PINENTRY_USER_DATA of the process that needs the key. */
  userData: string;
  /** That process, when gpg-agent knows it. */
  pid?: number;
  /** Aborted when gpg-agent hangs up: the command was killed. */
  signal: AbortSignal;
}

/** The secret, true for a confirmation, or undefined when the user cancels. */
export type Ask = (request: PinentryRequest) => Promise<string | true | undefined>;

// GPG_ERR_SOURCE_PINENTRY << 24 | code, as GnuPG's own pinentries send them.
const CANCELED = "ERR 83886179 Operation cancelled <Pinentry>";
const NOT_IMPLEMENTED = "ERR 83886149 Not implemented <Pinentry>";
const UNKNOWN_COMMAND = "ERR 83886355 Unknown IPC command <Pinentry>";
const MAX_LINE = 4096;

export function serveAssuan(socket: Socket, ask: Ask): void {
  const closed = new AbortController();
  let texts = { description: "", prompt: "", error: "" };
  let userData = "";
  let pid: number | undefined;
  let buffer = "";
  let queue = Promise.resolve();

  const send = (line: string) => { if (!socket.destroyed) socket.write(`${line}\n`); };
  const request = async (kind: PinentryRequest["kind"]) => {
    const answer = await ask({ kind, ...texts, userData, pid, signal: closed.signal });
    texts.error = ""; // shown once, like other pinentries
    if (answer === undefined) return send(CANCELED);
    if (typeof answer === "string" && answer) send(`D ${escape(answer)}`);
    send("OK");
  };

  const handle = async (line: string): Promise<void> => {
    const space = line.indexOf(" ");
    const command = (space < 0 ? line : line.slice(0, space)).toUpperCase();
    const argument = space < 0 ? "" : line.slice(space + 1).trim();
    switch (command) {
      case "OPTION": {
        const [, name, value = ""] = /^([^=\s]+)\s*=?\s*(.*)$/.exec(argument) ?? [];
        if (name === "pinentry-user-data") userData = value;
        if (name === "owner") pid = Number.parseInt(value, 10) || undefined;
        return send("OK");
      }
      case "SETDESC": texts.description = plain(argument); return send("OK");
      case "SETPROMPT": texts.prompt = plain(argument).replace(/:\s*$/, ""); return send("OK");
      case "SETERROR": texts.error = plain(argument); return send("OK");
      case "SETTITLE": case "SETOK": case "SETCANCEL": case "SETNOTOK": case "SETKEYINFO": case "SETTIMEOUT":
      case "NOP": case "": return send("OK");
      case "RESET": texts = { description: "", prompt: "", error: "" }; return send("OK");
      case "GETINFO": {
        const info = { flavor: "pi", version: "1.0", ttyinfo: "- - -", pid: String(process.pid) }[argument];
        if (info) send(`D ${info}`);
        return send(info ? "OK" : NOT_IMPLEMENTED);
      }
      // gpg-agent then asks for a new passphrase twice itself.
      case "SETREPEAT": case "SETREPEATERROR": case "SETQUALITYBAR": case "SETGENPIN": return send(NOT_IMPLEMENTED);
      case "GETPIN": return request("secret");
      case "CONFIRM": return request(argument.includes("--one-button") ? "message" : "confirm");
      case "MESSAGE": return request("message");
      case "BYE": send("OK"); socket.end(); return;
      default: return send(UNKNOWN_COMMAND);
    }
  };

  socket.setEncoding("utf8");
  socket.on("error", () => {});
  socket.on("close", () => closed.abort());
  socket.on("end", () => closed.abort());
  socket.on("data", (data: string) => {
    buffer += data;
    if (buffer.length > MAX_LINE && !buffer.includes("\n")) return socket.destroy();
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) queue = queue.then(() => handle(line)).catch(() => { socket.destroy(); });
  });
  send("OK Pi pinentry");
}

function escape(text: string): string {
  return text.replace(/[%\r\n]/g, (char) => encodeURIComponent(char));
}

/** Percent-decoded, without control characters (GnuPG aligns labels with \x1f). */
function plain(text: string): string {
  const bytes = Buffer.from(text).toString("latin1")
    .replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  return Buffer.from(bytes, "latin1").toString().replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "").trim();
}
