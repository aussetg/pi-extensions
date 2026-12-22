// The shells the bash tool can run, and how they receive the model's command.
//
// `bash -c COMMAND` puts the text in the process arguments, where the command's
// own `pgrep -f` and `pkill -f` find it: wait loops never end, and pkill kills
// the shell it runs in. The environment is invisible to both, and the runner
// removes the variable before the command starts.

import { existsSync } from "node:fs";
import type { Shell } from "../shell-analysis/types.ts";

export const DEFAULT_BASH = "/bin/bash";
const COMMAND_VARIABLE = "PI_BASH_COMMAND";

// The `unset` shares the command's first line, so $LINENO and error line numbers
// match `bash -c`.
const RUNNER = `eval -- "unset ${COMMAND_VARIABLE}; $${COMMAND_VARIABLE}"`;

/** Without the user's configuration, like `bash -c`. nu looks up `use` and `source` paths beside the script. */
const OTHER_SHELLS: Record<Exclude<Shell, "bash">, { path: string; options: string; note: string }> = {
  fish: {
    path: "/usr/bin/fish",
    options: "--no-config",
    note: "fish continues after a failed inline script or apply_edit: chain what depends on it with `&&`.",
  },
  nu: {
    path: "/usr/bin/nu",
    options: `--no-config-file -I "$PWD"`,
    note: "nu stops at the first external command that fails, and fits its tables into 80 columns: " +
      "end with `to json` or `to tsv` to see everything.",
  },
};

export const INSTALLED_SHELLS: readonly Shell[] = [
  "bash",
  ...(["fish", "nu"] as const).filter((shell) => existsSync(OTHER_SHELLS[shell].path)),
];

export const SHELL_GUIDANCE = [
  "Shell that runs the command (default bash). The others start without the user's configuration.",
  ...INSTALLED_SHELLS.flatMap((shell) => shell === "bash" ? [] : [OTHER_SHELLS[shell].note]),
].join(" ");

/** The shell a call asks for, or undefined for an unknown name (or one still being streamed). */
export function shellArg(args: unknown): Shell | undefined {
  const shell = (args as { shell?: unknown } | null | undefined)?.shell ?? "bash";
  return shell === "bash" || shell === "fish" || shell === "nu" ? shell : undefined;
}

// Models write edits as `python3 - <<EOF`, then build or commit on the next line.
// When the edit fails, the rest would run on unchanged files and hide the failure
// behind its own exit status. `set -e` is too blunt: a grep without matches would
// stop too. An ERR trap follows the same rules (`||`, `&&`, `if` and `!` handle a
// failure), and this one only acts on inline Python and apply_edit.
const ASSIGNMENTS = String.raw`([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*[[:space:]]+)*`;
const LAUNCHER = String.raw`((uv[[:space:]]+run|timeout|time|env)[[:space:]]([^<]*[[:space:]])?)?`;
const PYTHON = String.raw`([^[:space:]<]*/)?python[0-9.]*([[:space:]][^<]*)?<<-?[^<]`;
const APPLY_EDIT = String.raw`apply_edit([[:space:]]|$)`;
const EDIT_SCRIPT = `^${ASSIGNMENTS}(${LAUNCHER}${PYTHON}|${APPLY_EDIT})`;
const STOP_AFTER_FAILED_EDIT = `trap '__pi_status=$? __pi_pattern="${EDIT_SCRIPT.replace(/\$/g, "\\$")}"; ` +
  `if [[ $BASH_COMMAND =~ $__pi_pattern ]]; then ` +
  `echo "Stopped: apply_edit or an inline script failed (exit $__pi_status), so the rest of the command did not run." >&2; ` +
  `exit "$__pi_status"; fi' ERR; `;

export const FAILED_EDIT_GUIDANCE =
  "In bash, when an inline Python script (`python3 - <<EOF`) or apply_edit fails, the rest of the command does not run; " +
  "handle the failure with `||` or `if` to continue. ";

/** Runs the command that `bashCommandEnv` puts in the environment. */
export function bashRunnerCommand(shell: Shell = "bash"): string {
  if (shell === "bash") return `${DEFAULT_BASH} -c '${RUNNER}'`;
  // nu has no eval. As a script on a descriptor, the text stays out of the
  // arguments and errors name the right line.
  const { path, options } = OTHER_SHELLS[shell];
  return `${DEFAULT_BASH} -c 'script=$${COMMAND_VARIABLE}; unset ${COMMAND_VARIABLE}; ` +
    `exec ${path} ${options} /dev/fd/3 3<<<"$script"'`;
}

export function bashCommandEnv(command: string, shell: Shell = "bash"): Record<string, string> {
  return { [COMMAND_VARIABLE]: shell === "bash" ? STOP_AFTER_FAILED_EDIT + command : command };
}
