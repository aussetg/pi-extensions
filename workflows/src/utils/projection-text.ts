/** Control and bidi characters become U+FFFD; long text ends in an ellipsis. */
export function boundedWorkflowProjectionText(value: unknown, maximum = 2_048): string {
  const clean = String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "�");
  const scalars = Array.from(clean);
  return scalars.length <= maximum ? clean : `${scalars.slice(0, Math.max(0, maximum - 1)).join("")}…`;
}
