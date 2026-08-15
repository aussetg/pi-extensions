import type { ShellPath } from "./types.ts";

/**
 * Accept only glob operands whose expansion cannot turn into command options.
 *
 * This intentionally excludes leading wildcards, bracket expressions,
 * recursive `**`, parameter-derived patterns, and shell metacharacters.
 */
export function isSimplePathGlob(
  value: ShellPath,
): value is Extract<ShellPath, { kind: "dynamic" }> {
  if (
    typeof value === "string" ||
    value.kind !== "dynamic" ||
    value.reason !== "glob"
  ) {
    return false;
  }
  const pattern = value.expression;
  const firstWildcard = pattern.search(/[*?]/);
  return (
    firstWildcard > 0 &&
    pattern.lastIndexOf("/", firstWildcard) >= 0 &&
    !pattern.startsWith("-") &&
    !pattern.includes("**") &&
    !/[\s[\]{}()$`'"\\;&|<>]/.test(pattern)
  );
}
