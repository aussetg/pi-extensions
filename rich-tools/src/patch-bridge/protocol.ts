// Shared by the plain Node client and the embedded-Bun server. One JSON frame
// per connection; no shell evaluation, tool dispatch, or automatic retries.
// The client only sends bytes; every input check happens in the server.
//
// Deliberately .ts with erasable syntax only: Pi's /reload re-evaluates .ts
// through jiti, but natively imported .mjs stays cached for the process
// lifetime. /usr/bin/node (>= 22.18) strips the types for the client.
import type { BridgeTool } from "../patch-operation-contract.ts";

export type { BridgeTool };
export const VERSION = 2;
export const MAX_PATCH_BYTES = 256 * 1024;
export const MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 64 * 1024;
export const MAX_TEXT_BYTES = 16 * 1024;
export const SOCKET_ENV = "PI_PATCH_BRIDGE_SOCKET";
export const CAPABILITY_ENV = "PI_PATCH_BRIDGE_CAPABILITY";
export const BIN_ENV = "PI_PATCH_BRIDGE_BIN";

/** Each executable exists only while its native tool is active. */
export const TOOL_GATES: Readonly<Record<BridgeTool, string>> = { apply_patch: "apply_patch", apply_edit: "edit" };
export const BRIDGE_TOOLS = Object.keys(TOOL_GATES) as BridgeTool[];

export interface PatchBridgeRequest {
  version: number;
  capability: string;
  requestId: string;
  tool: BridgeTool;
  /** Patch envelope (apply_patch) or edit JSON (apply_edit), exactly as submitted. */
  input: string;
}

const REQUEST_KEYS = "capability,input,requestId,tool,version";

export function parseRequest(value: any): PatchBridgeRequest {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).sort().join(",") !== REQUEST_KEYS ||
      value.version !== VERSION ||
      typeof value.capability !== "string" || !/^[a-f0-9]{64}$/.test(value.capability) ||
      typeof value.requestId !== "string" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.requestId) ||
      !BRIDGE_TOOLS.includes(value.tool) ||
      typeof value.input !== "string" || !value.input.length ||
      Buffer.byteLength(value.input) > MAX_PATCH_BYTES ||
      !(value.input as string & { isWellFormed(): boolean }).isWellFormed() || value.input.includes("\0")) {
    throw new Error(value?.version !== undefined && value.version !== VERSION
      ? `Patch bridge protocol ${value.version} does not match Pi's ${VERSION}; /reload Pi.`
      : "Invalid patch bridge request (version, fields, tool, UTF-8, or size).");
  }
  return value;
}

export interface EditFileInput {
  path: string;
  edits: Array<{ oldText: string; newText: string; replaceAll?: boolean; expectedCount?: number }>;
}

const FILE_KEYS = new Set(["path", "edits"]);
const EDIT_KEYS = new Set(["oldText", "newText", "replaceAll", "expectedCount"]);

/**
 * apply_edit input: `[{path, edits: [{oldText, newText, replaceAll?, expectedCount?}]}]`,
 * or one such object. Strict keys, so a misspelt `expected_count` cannot be ignored.
 * Shape only; matching rules live in the edit planner.
 */
export function parseEditFiles(text: string): EditFileInput[] {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch (error) { throw new Error(`Edit input is not valid JSON: ${(error as Error).message}`); }
  const files = Array.isArray(value) ? value : [value];
  if (files.length === 0) throw new Error("Edit input must name at least one file.");
  return files.map((file: any, i: number): EditFileInput => {
    const where = `files[${i}]`;
    if (!file || typeof file !== "object" || Array.isArray(file)) throw new Error(`${where} must be {path, edits}.`);
    const extra = Object.keys(file).filter((key) => !FILE_KEYS.has(key));
    if (extra.length) throw new Error(`${where} has unknown field(s): ${extra.join(", ")}.`);
    if (typeof file.path !== "string" || !file.path.length) throw new Error(`${where}.path must be a non-empty string.`);
    if (!Array.isArray(file.edits) || !file.edits.length) throw new Error(`${where}.edits must be a non-empty array.`);
    return {
      path: file.path,
      edits: file.edits.map((edit: any, j: number) => {
        const at = `${where}.edits[${j}]`;
        if (!edit || typeof edit !== "object" || Array.isArray(edit)) throw new Error(`${at} must be an object.`);
        const unknown = Object.keys(edit).filter((key) => !EDIT_KEYS.has(key));
        if (unknown.length) throw new Error(`${at} has unknown field(s): ${unknown.join(", ")}.`);
        if (typeof edit.oldText !== "string" || typeof edit.newText !== "string") {
          throw new Error(`${at} needs string oldText and newText.`);
        }
        if (edit.replaceAll !== undefined && typeof edit.replaceAll !== "boolean") throw new Error(`${at}.replaceAll must be a boolean.`);
        if (edit.expectedCount !== undefined && (!Number.isInteger(edit.expectedCount) || edit.expectedCount < 1)) {
          throw new Error(`${at}.expectedCount must be an integer >= 1.`);
        }
        return {
          oldText: edit.oldText, newText: edit.newText,
          ...(edit.replaceAll !== undefined ? { replaceAll: edit.replaceAll } : {}),
          ...(edit.expectedCount !== undefined ? { expectedCount: edit.expectedCount } : {}),
        };
      }),
    };
  });
}

export function boundedText(text: unknown, maximum = MAX_TEXT_BYTES): string {
  // Render controls visibly instead of allowing paths or diagnostics to inject
  // terminal escape sequences. Truncation is a presentation limit, not parsing.
  const safe = String(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g,
    (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
  const bytes = Buffer.from(safe);
  return bytes.length <= maximum ? safe
    : `${bytes.subarray(0, maximum - 80).toString("utf8")}\n[Patch bridge text truncated]`;
}
