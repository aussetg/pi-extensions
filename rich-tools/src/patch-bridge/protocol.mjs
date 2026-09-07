// Shared by the plain Node client and the embedded-Bun server. One JSON frame
// per connection; no shell evaluation, tool dispatch, or automatic retries.
export const VERSION = 1;
export const MAX_PATCH_BYTES = 256 * 1024;
export const MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 64 * 1024;
export const MAX_TEXT_BYTES = 16 * 1024;
export const SOCKET_ENV = "PI_PATCH_BRIDGE_SOCKET";
export const CAPABILITY_ENV = "PI_PATCH_BRIDGE_CAPABILITY";
export const BIN_ENV = "PI_PATCH_BRIDGE_BIN";

export function parseRequest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).sort().join(",") !== "capability,patch,requestId,version" ||
      value.version !== VERSION ||
      typeof value.capability !== "string" || !/^[a-f0-9]{64}$/.test(value.capability) ||
      typeof value.requestId !== "string" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.requestId) ||
      typeof value.patch !== "string" || !value.patch.length ||
      Buffer.byteLength(value.patch) > MAX_PATCH_BYTES ||
      !value.patch.isWellFormed() || value.patch.includes("\0")) {
    throw new Error("Invalid patch bridge request (version, fields, UTF-8, or size).");
  }
  return value;
}

export function boundedText(text, maximum = MAX_TEXT_BYTES) {
  // Render controls visibly instead of allowing paths or diagnostics to inject
  // terminal escape sequences. Truncation is a presentation limit, not parsing.
  const safe = String(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g,
    (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
  const bytes = Buffer.from(safe);
  return bytes.length <= maximum ? safe
    : `${bytes.subarray(0, maximum - 80).toString("utf8")}\n[Patch bridge text truncated]`;
}
