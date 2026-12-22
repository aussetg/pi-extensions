// How Bash receives the model's command.
//
// `bash -c COMMAND` puts the text in the process arguments, where the command's
// own `pgrep -f` and `pkill -f` find it: wait loops never end, and pkill kills
// the shell it runs in. The environment is invisible to both, and the runner
// removes the variable before the command starts.

export const DEFAULT_BASH = "/bin/bash";
const COMMAND_VARIABLE = "PI_BASH_COMMAND";

// The `unset` shares the command's first line, so $LINENO and error line numbers
// match `bash -c`.
const RUNNER = `eval -- "unset ${COMMAND_VARIABLE}; $${COMMAND_VARIABLE}"`;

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
  "When an inline Python script (`python3 - <<EOF`) or apply_edit fails, the rest of the command does not run; " +
  "handle the failure with `||` or `if` to continue. ";

/** Runs the command that `bashCommandEnv` puts in the environment. */
export function bashRunnerCommand(): string {
  return `${DEFAULT_BASH} -c '${RUNNER}'`;
}

export function bashCommandEnv(command: string): Record<string, string> {
  return { [COMMAND_VARIABLE]: STOP_AFTER_FAILED_EDIT + command };
}
