#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const MAX_FRAME = 20 * 1024 * 1024;
const MAX_TEXT = 16 * 1024 * 1024;
const ZERO = "0000000000000000";
const [transitionId, writableObjectId, policyHash, workspaceInput] =
  process.argv.slice(2);

if (
  !/^transition_[a-f0-9]{32}$/u.test(transitionId ?? "")
  || !/^obj_[a-f0-9]{32}$/u.test(writableObjectId ?? "")
  || !/^sha256:[a-f0-9]{64}$/u.test(policyHash ?? "")
  || !workspaceInput
) {
  process.exit(2);
}

const workspace = path.resolve(workspaceInput);
const status = processStatus();
const uid = String(process.getuid?.() ?? -1);
const gid = String(process.getgid?.() ?? -1);
const groups = (process.getgroups?.() ?? []).map(String).sort(decimalOrder);
const capabilities = {
  inheritable: status.CapInh,
  permitted: status.CapPrm,
  effective: status.CapEff,
  bounding: status.CapBnd,
  ambient: status.CapAmb,
};
if (
  uid !== "2000"
  || gid !== "2000"
  || groups.length !== 1
  || groups[0] !== "2000"
  || Object.values(capabilities).some(value => value !== ZERO)
  || status.NoNewPrivs !== "1"
  || !statusLineIsSafe(status)
) {
  process.exit(126);
}

const root = fs.realpathSync(workspace);
if (root !== workspace) process.exit(126);
const rootStatus = fs.statSync(root);
if (!rootStatus.isDirectory()) process.exit(126);
const readyBody = {
  format: "pi-workflow-writer-ready",
  formatVersion: 1,
  transitionId,
  writableObjectId,
  policyHash,
  pid: String(process.pid),
  uid,
  gid,
  groups,
  capabilityMasks: capabilities,
  noNewPrivileges: true,
  cgroup: unifiedCgroup(fs.readFileSync("/proc/self/cgroup", "utf8")),
  workspace: {
    device: String(rootStatus.dev),
    inode: String(rootStatus.ino),
    uid: String(rootStatus.uid),
    gid: String(rootStatus.gid),
    mode: rootStatus.mode & 0o7777,
    readOnly: false,
  },
};
const ready = { ...readyBody, readyHash: stableHash(readyBody) };
writeFrame(ready);
process.on("SIGUSR1", () => writeFrame(ready));

let input = Buffer.alloc(0);
let queue = Promise.resolve();
process.stdin.on("data", chunk => {
  input = Buffer.concat([input, Buffer.from(chunk)]);
  if (input.length > MAX_FRAME) fatal("request frame exceeded its bound");
  for (;;) {
    const newline = input.indexOf(0x0a);
    if (newline < 0) break;
    const frame = input.subarray(0, newline);
    input = input.subarray(newline + 1);
    queue = queue.then(async () => {
      const request = parseRequest(frame);
      const startedAt = new Date().toISOString();
      let status = "completed";
      let value;
      try {
        value = await execute(request.operation);
        if (value?.timedOut) status = "timed-out";
        else if (value?.outputLimited) status = "output-limited";
        else if (value?.ok === false) status = "failed";
      } catch (error) {
        status = "failed";
        value = {
          ok: false,
          error: bounded(error instanceof Error ? error.message : String(error)),
        };
      }
      const body = {
        format: "pi-workflow-writer-result",
        formatVersion: 1,
        transitionId,
        writableObjectId,
        requestId: request.requestId,
        requestHash: request.requestHash,
        sequence: request.sequence,
        status,
        value,
        startedAt,
        completedAt: new Date().toISOString(),
      };
      writeFrame({ ...body, resultHash: stableHash(body) });
    }).catch(error => fatal(error instanceof Error ? error.message : String(error)));
  }
});
process.stdin.on("end", () => {
  if (input.length !== 0) fatal("partial request frame");
  void queue.then(() => process.exit(0));
});
process.stdin.on("error", error => fatal(error.message));

async function execute(operation) {
  if (operation.kind === "edit") {
    const target = confinedTarget(operation.path, {
      allowAbsent: false,
      allowSymlink: false,
    });
    const source = fs.readFileSync(target);
    if (source.length > MAX_TEXT) throw new Error("edit target is oversized");
    const text = decodeUtf8(source, "edit target");
    const first = text.indexOf(operation.oldText);
    if (first < 0 || text.indexOf(operation.oldText, first + operation.oldText.length) >= 0) {
      throw new Error("edit oldText must occur exactly once");
    }
    const output = Buffer.from(
      `${text.slice(0, first)}${operation.newText}${
        text.slice(first + operation.oldText.length)
      }`,
      "utf8",
    );
    if (output.length > MAX_TEXT) throw new Error("edit result is oversized");
    replaceFile(target, output, fs.statSync(target).mode & 0o777);
    return toolValue(`Edited ${operation.path}.`, { path: operation.path });
  }
  if (operation.kind === "write") {
    const target = confinedTarget(operation.path, {
      allowAbsent: true,
      allowSymlink: false,
    });
    const content = Buffer.from(operation.content, "utf8");
    if (content.length > MAX_TEXT) throw new Error("write content is oversized");
    let mode = 0o644;
    try {
      const state = fs.lstatSync(target);
      if (!state.isFile() || state.isSymbolicLink()) {
        throw new Error("write target is not a regular file");
      }
      mode = state.mode & 0o777;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    replaceFile(target, content, mode);
    return toolValue(`Wrote ${content.length} bytes to ${operation.path}.`, {
      path: operation.path,
      bytes: content.length,
    });
  }
  if (operation.kind === "delete") {
    const target = confinedTarget(operation.path, {
      allowAbsent: false,
      allowSymlink: true,
    });
    const state = fs.lstatSync(target);
    if (!state.isFile() && !state.isSymbolicLink()) {
      throw new Error("delete target is not a regular file or symbolic link");
    }
    fs.unlinkSync(target);
    syncDirectory(path.dirname(target));
    return toolValue(`Deleted ${operation.path}.`, { path: operation.path });
  }
  return await command(operation);
}

async function command(operation) {
  const cwd = operation.cwd === "."
    ? root
    : confinedDirectory(operation.cwd);
  const child = spawn(operation.argv[0], operation.argv.slice(1), {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      HOME: "/tmp",
      PATH: "/usr/local/sbin:/usr/local/bin:/usr/bin:/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      ...operation.environment,
    },
  });
  let stdout = Buffer.alloc(0);
  let stderr = Buffer.alloc(0);
  let outputLimited = false;
  let timedOut = false;
  const append = (current, chunk) => {
    const remaining = Math.max(
      0,
      operation.outputLimitBytes - stdout.length - stderr.length,
    );
    const retained = Buffer.from(chunk).subarray(0, remaining);
    if (retained.length !== chunk.length) {
      outputLimited = true;
      child.kill("SIGKILL");
    }
    return Buffer.concat([current, retained]);
  };
  child.stdout.on("data", chunk => { stdout = append(stdout, chunk); });
  child.stderr.on("data", chunk => { stderr = append(stderr, chunk); });
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, operation.timeoutMs);
  timer.unref?.();
  const outcome = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  }).finally(() => clearTimeout(timer));
  return {
    ok: !timedOut && !outputLimited && outcome.code === 0,
    exitCode: outcome.code,
    ...(outcome.signal ? { signal: outcome.signal } : {}),
    stdout: stdout.toString("utf8"),
    stderr: stderr.toString("utf8"),
    timedOut,
    outputLimited,
    network: "private-systemd-namespace",
    cgroup: unifiedCgroup(fs.readFileSync("/proc/self/cgroup", "utf8")),
  };
}

function parseRequest(frame) {
  if (!frame.length || frame.length > MAX_FRAME) throw new Error("invalid request frame");
  const text = frame.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(frame)) throw new Error("request is not UTF-8");
  const request = JSON.parse(text);
  if (
    request?.format !== "pi-workflow-writer-request"
    || request.formatVersion !== 1
    || request.transitionId !== transitionId
    || request.writableObjectId !== writableObjectId
    || request.policyHash !== policyHash
    || !/^writer_request_[a-f0-9]{32}$/u.test(request.requestId ?? "")
    || !Number.isSafeInteger(request.sequence)
    || request.sequence < 1
    || request.requestHash !== stableHash(without(request, "requestHash"))
    || stableJson(request) !== text
  ) {
    throw new Error("request authority or hash is invalid");
  }
  return request;
}

function confinedTarget(relative, options = {
  allowAbsent: false,
  allowSymlink: false,
}) {
  semanticPath(relative);
  const parts = relative.split("/");
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = path.join(parent, part);
    const state = fs.lstatSync(parent);
    if (!state.isDirectory() || state.isSymbolicLink()) {
      throw new Error("path traverses a non-directory or symbolic link");
    }
  }
  const target = path.join(parent, parts.at(-1));
  try {
    const state = fs.lstatSync(target);
    if (state.isSymbolicLink() && !options.allowSymlink) {
      throw new Error("path resolves through a symbolic link");
    }
  } catch (error) {
    if (error?.code !== "ENOENT" || !options.allowAbsent) throw error;
  }
  return target;
}

function confinedDirectory(relative) {
  const target = confinedTarget(relative, {
    allowAbsent: false,
    allowSymlink: false,
  });
  const state = fs.lstatSync(target);
  if (!state.isDirectory() || state.isSymbolicLink()) {
    throw new Error("command cwd is not a real directory");
  }
  return target;
}

function semanticPath(value) {
  if (
    typeof value !== "string"
    || !value
    || value.startsWith("/")
    || value.endsWith("/")
    || value.includes("\\")
    || value.includes("\0")
    || Buffer.byteLength(value) > 4096
    || value.split("/").some(component =>
      !component
      || component === "."
      || component === ".."
      || component === ".git"
      || component.startsWith(".pi-workflow-"))
  ) {
    throw new Error("invalid semantic path");
  }
}

function replaceFile(target, content, mode) {
  const parent = path.dirname(target);
  const stage = path.join(parent, `.pi-workflow-writer-${crypto.randomUUID()}.stage`);
  const descriptor = fs.openSync(
    stage,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
    mode,
  );
  try {
    fs.writeFileSync(descriptor, content);
    fs.fchmodSync(descriptor, mode);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  try {
    fs.renameSync(stage, target);
    syncDirectory(parent);
  } catch (error) {
    try { fs.unlinkSync(stage); } catch {}
    throw error;
  }
}

function syncDirectory(directory) {
  const descriptor = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
}

function processStatus() {
  const result = {};
  for (const line of fs.readFileSync("/proc/self/status", "utf8").split("\n")) {
    const at = line.indexOf(":");
    if (at > 0) result[line.slice(0, at)] = line.slice(at + 1).trim();
  }
  return result;
}

function statusLineIsSafe(value) {
  return ["Uid", "Gid", "Groups", "NoNewPrivs", "CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]
    .every(field => typeof value[field] === "string");
}

function unifiedCgroup(text) {
  const lines = text.trim().split("\n");
  const match = lines.length === 1 ? /^0::(\/[^\0\r\n]*)$/u.exec(lines[0]) : null;
  if (!match) throw new Error("process has no exact cgroup v2 identity");
  return match[1];
}

function toolValue(text, details) {
  return { content: [{ type: "text", text }], details };
}

function decodeUtf8(value, label) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(value);
  } catch {
    throw new Error(`${label} is not UTF-8`);
  }
}

function stableHash(value) {
  return `sha256:${crypto.createHash("sha256").update(stableJson(value)).digest("hex")}`;
}

function stableJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  return `{${Object.keys(value).sort().map(key =>
    `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
}

function without(value, key) {
  const result = { ...value };
  delete result[key];
  return result;
}

function writeFrame(value) {
  const bytes = Buffer.from(`${stableJson(value)}\n`, "utf8");
  if (bytes.length > MAX_FRAME) fatal("response frame exceeded its bound");
  let offset = 0;
  while (offset < bytes.length) {
    offset += fs.writeSync(1, bytes, offset, bytes.length - offset);
  }
}

function bounded(value) {
  return Array.from(String(value).replace(/[\u0000-\u001f\u007f]/gu, " "))
    .slice(0, 2000).join("") || "Writer operation failed";
}

function decimalOrder(left, right) {
  const a = BigInt(left);
  const b = BigInt(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

function fatal(message) {
  try {
    fs.writeSync(2, `${bounded(message)}\n`);
  } finally {
    process.exit(125);
  }
}
