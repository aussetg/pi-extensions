/** Arguments that say what a tool call is about, most telling first. */
const PREVIEW_KEYS = ["command", "cmd", "path", "file_path", "filePath", "query", "pattern", "url", "name"];

/** One short line of a tool call's arguments for live presentation: its
 * path, command, query or similar. Never part of evidence or replay. */
export function toolPreview(toolName: string, args: unknown): string | undefined {
  if (["finish_work", "report_progress", "log_result"].includes(toolName)) return undefined;
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const record = args as Record<string, unknown>;
  const value = PREVIEW_KEYS.map(key => record[key]).find(entry => typeof entry === "string" && entry.trim())
    ?? Object.values(record).find(entry => typeof entry === "string" && entry.trim());
  if (typeof value !== "string") return undefined;
  const line = value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/gu, " ").replace(/\s+/gu, " ").trim();
  const scalars = Array.from(line);
  return !line ? undefined : scalars.length <= 120 ? line : `${scalars.slice(0, 119).join("")}…`;
}
