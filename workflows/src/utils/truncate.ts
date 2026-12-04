export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function truncateBytes(text: string, maxBytes: number, suffix = "…"): string {
  if (byteLength(text) <= maxBytes) return text;
  let out = text.slice(0, Math.max(0, maxBytes - suffix.length));
  while (byteLength(out + suffix) > maxBytes && out.length > 0) out = out.slice(0, -1);
  return out + suffix;
}

export function stripAnsi(text: string): string {
  // CSI + OSC-ish control sequences, enough for sanitizing untrusted workflow text.
  return text.replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "").replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
}

export interface SanitizeRenderedLineOptions {
  preserveAnsi?: boolean;
  tabWidth?: number;
}

const SGR_RESET = "\u001b[0m";
const BIDI_CONTROLS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

export function sanitizeRenderedLine(value: unknown, maxBytes = 16_384, options: SanitizeRenderedLineOptions = {}): string {
  const tabWidth = clamp(Math.trunc(options.tabWidth ?? 4), 1, 16);
  const text = options.preserveAnsi ? stripAnsiExceptSgr(String(value ?? "")) : stripAnsiSequences(String(value ?? ""));
  const controls = options.preserveAnsi ? /[\u0000-\u0008\u000B\u000C\u000E-\u001A\u001C-\u001F\u007F]/g : /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
  const sanitized = text
    .replace(/\r\n?/g, "\n")
    .replace(controls, "�")
    .replace(BIDI_CONTROLS, "�")
    .replace(/\t/g, " ".repeat(tabWidth))
    .replace(/\n+/g, " ↵ ");
  const truncated = truncateBytes(sanitized, maxBytes);
  return options.preserveAnsi ? appendSgrResetIfOpen(stripAnsiExceptSgr(truncated), maxBytes) : truncated;
}

export function visibleWidth(text: string): number {
  let width = 0;
  const clean = stripAnsi(text);
  for (let i = 0; i < clean.length; ) {
    const codePoint = clean.codePointAt(i);
    if (codePoint === undefined) break;
    width += codePointWidth(codePoint);
    i += codePoint > 0xffff ? 2 : 1;
  }
  return width;
}

export function truncateToWidth(text: string, width: number, suffix = "…"): string {
  if (width <= 0) return "";
  if (visibleWidth(text) <= width) return appendSgrResetIfOpen(text);
  const suffixWidth = visibleWidth(suffix);
  if (width <= suffixWidth) return appendSgrResetIfOpen(takeVisible(suffix, width));
  return appendSgrResetIfOpen(takeVisible(text, width - suffixWidth) + suffix);
}

export function padToWidth(text: string, width: number): string {
  const clipped = truncateToWidth(text, width, "");
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

function takeVisible(text: string, width: number): string {
  let out = "";
  let used = 0;
  for (let i = 0; i < text.length && used < width; ) {
    const ansiEnd = readAnsiSequenceEnd(text, i);
    if (ansiEnd !== undefined) {
      out += text.slice(i, ansiEnd);
      i = ansiEnd;
      continue;
    }

    const codePoint = text.codePointAt(i);
    if (codePoint === undefined) break;
    const char = String.fromCodePoint(codePoint);
    const charWidth = codePointWidth(codePoint);
    if (used + charWidth > width) break;
    out += char;
    used += charWidth;
    i += char.length;
  }
  return out;
}

function codePointWidth(codePoint: number): number {
  if (codePoint === 0) return 0;
  if (codePoint === 0x09) return 4;
  if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0;
  if (isCombiningOrFormat(codePoint)) return 0;
  if (isWideCodePoint(codePoint)) return 2;
  return 1;
}

function isCombiningOrFormat(codePoint: number): boolean {
  return (
    codePoint === 0x200d ||
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f) ||
    (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  );
}

function isWideCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    codePoint === 0x2329 ||
    codePoint === 0x232a ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  );
}

function readAnsiSequenceEnd(text: string, start: number): number | undefined {
  if (text.charCodeAt(start) !== 0x1b) return undefined;
  const next = text[start + 1];
  if (!next) return undefined;

  if (next === "[") {
    for (let i = start + 2; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0x40 && code <= 0x7e) return i + 1;
    }
    return text.length;
  }

  if (next === "]") {
    for (let i = start + 2; i < text.length; i++) {
      if (text.charCodeAt(i) === 0x07) return i + 1;
      if (text.charCodeAt(i) === 0x1b && text[i + 1] === "\\") return i + 2;
    }
    return text.length;
  }

  return Math.min(text.length, start + 2);
}

function stripAnsiSequences(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; ) {
    if (text.charCodeAt(i) === 0x1b) {
      i = readAnsiSequenceEnd(text, i) ?? i + 1;
      continue;
    }
    const codePoint = text.codePointAt(i);
    if (codePoint === undefined) break;
    const char = String.fromCodePoint(codePoint);
    out += char;
    i += char.length;
  }
  return out;
}

function stripAnsiExceptSgr(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; ) {
    if (text.charCodeAt(i) === 0x1b) {
      const end = readAnsiSequenceEnd(text, i) ?? i + 1;
      const sequence = text.slice(i, end);
      if (isSafeSgrSequence(sequence) || isSafeHyperlinkSequence(sequence)) out += sequence;
      i = end;
      continue;
    }
    const codePoint = text.codePointAt(i);
    if (codePoint === undefined) break;
    const char = String.fromCodePoint(codePoint);
    out += char;
    i += char.length;
  }
  return out;
}

const HYPERLINK_CLOSE = "\u001b]8;;\u001b\\";

/** A cut inside an OSC 8 link must not leave the rest of the screen linked. */
function closeOpenHyperlink(text: string): string {
  const last = text.lastIndexOf("\u001b]8;;");
  if (last < 0) return text;
  const end = readAnsiSequenceEnd(text, last) ?? text.length;
  return end - last > HYPERLINK_CLOSE.length ? text + HYPERLINK_CLOSE : text;
}

function appendSgrResetIfOpen(input: string, maxBytes?: number): string {
  const text = closeOpenHyperlink(input);
  if (!hasOpenSgr(text)) return text;
  if (maxBytes === undefined || byteLength(text + SGR_RESET) <= maxBytes) return text + SGR_RESET;

  const room = maxBytes - byteLength(SGR_RESET);
  if (room <= 0) return truncateBytes(stripAnsi(text), maxBytes, "");

  const clipped = stripAnsiExceptSgr(truncateBytes(text, room, ""));
  if (!hasOpenSgr(clipped)) return clipped;
  return clipped + SGR_RESET;
}

function hasOpenSgr(text: string): boolean {
  const active = new Set<SgrStyle>();
  for (let i = 0; i < text.length; ) {
    if (text.charCodeAt(i) === 0x1b) {
      const end = readAnsiSequenceEnd(text, i) ?? i + 1;
      const sequence = text.slice(i, end);
      if (isSafeSgrSequence(sequence)) applySgrSequence(active, sequence);
      i = end;
      continue;
    }

    const codePoint = text.codePointAt(i);
    if (codePoint === undefined) break;
    i += String.fromCodePoint(codePoint).length;
  }
  return active.size > 0;
}

type SgrStyle =
  | "background"
  | "blink"
  | "conceal"
  | "font"
  | "foreground"
  | "frame"
  | "ideogram"
  | "intensity"
  | "inverse"
  | "italic"
  | "overline"
  | "proportional"
  | "strike"
  | "underline"
  | "underline-color"
  | "unknown";

function applySgrSequence(active: Set<SgrStyle>, sequence: string): void {
  const body = sequence.slice(2, -1);
  if (body === "") {
    active.clear();
    return;
  }
  const parameters = body.split(";");
  for (let index = 0; index < parameters.length; index++) {
    const parameter = parameters[index]!;
    const code = Number(parameter.split(":", 1)[0]);
    if (!Number.isInteger(code)) continue;
    if (code === 0) active.clear();
    else if (code === 1 || code === 2) active.add("intensity");
    else if (code === 3) active.add("italic");
    else if (code === 4 || code === 21) active.add("underline");
    else if (code === 5 || code === 6) active.add("blink");
    else if (code === 7) active.add("inverse");
    else if (code === 8) active.add("conceal");
    else if (code === 9) active.add("strike");
    else if (code >= 11 && code <= 20) active.add("font");
    else if (code === 22) active.delete("intensity");
    else if (code === 23) active.delete("italic");
    else if (code === 24) active.delete("underline");
    else if (code === 25) active.delete("blink");
    else if (code === 26) active.add("proportional");
    else if (code === 27) active.delete("inverse");
    else if (code === 28) active.delete("conceal");
    else if (code === 29) active.delete("strike");
    else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) active.add("foreground");
    else if (code === 38) {
      active.add("foreground");
      index += extendedColorParameterCount(parameters, index);
    }
    else if (code === 39) active.delete("foreground");
    else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) active.add("background");
    else if (code === 48) {
      active.add("background");
      index += extendedColorParameterCount(parameters, index);
    }
    else if (code === 49) active.delete("background");
    else if (code === 10) active.delete("font");
    else if (code === 50) active.delete("proportional");
    else if (code === 51 || code === 52) active.add("frame");
    else if (code === 53) active.add("overline");
    else if (code === 54) active.delete("frame");
    else if (code === 55) active.delete("overline");
    else if (code === 58) {
      active.add("underline-color");
      index += extendedColorParameterCount(parameters, index);
    }
    else if (code === 59) active.delete("underline-color");
    else if (code >= 60 && code <= 64) active.add("ideogram");
    else if (code === 65) active.delete("ideogram");
    else active.add("unknown");
  }
}

function extendedColorParameterCount(parameters: readonly string[], index: number): number {
  if (parameters[index]?.includes(":")) return 0;
  const mode = Number(parameters[index + 1]);
  if (mode === 5) return Math.min(2, parameters.length - index - 1);
  if (mode === 2) return Math.min(4, parameters.length - index - 1);
  return 0;
}

/** OSC 8 open (printable URL, no parameters) or close, ended by ST or BEL.
 * Untrusted text cannot carry ESC this far; only renderers emit these. */
function isSafeHyperlinkSequence(sequence: string): boolean {
  return sequence.length <= 2_100 && /^\u001b\]8;;[\x21-\x7e]*(?:\u0007|\u001b\\)$/u.test(sequence);
}

function isSafeSgrSequence(sequence: string): boolean {
  if (!sequence.startsWith("\u001b[") || !sequence.endsWith("m") || sequence.length > 96) return false;
  return /^[0-9;:]*$/.test(sequence.slice(2, -1));
}

export function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}
