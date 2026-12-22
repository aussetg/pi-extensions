export function hasAnsiEscapes(text: string): boolean {
  return ansiEscapePattern().test(text);
}

export function stripAnsiEscapes(text: string): string {
  return text.replace(ansiEscapePattern(), "");
}

/**
 * What a terminal would still show: `\r` redraws the line, so each line keeps
 * its last visible frame. CRLF line endings become LF.
 */
export function collapseCarriageReturns(text: string): string {
  if (!text.includes("\r")) return text;
  return text.split("\n")
    .map((line) => line.includes("\r") ? line.split("\r").findLast(isVisibleFrame) ?? "" : line)
    .join("\n");
}

export function isVisibleFrame(frame: string): boolean {
  return stripAnsiEscapes(frame) !== "";
}

export function ansiEscapePattern(): RegExp {
  return /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[=>]|\x1b[@-_]/g;
}
