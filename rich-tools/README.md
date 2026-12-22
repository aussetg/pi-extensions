# rich-tools

Requires Pi 0.99.0 or newer (tool results with `isError`); tested on 1.1.0.

The native patch tool delegates to a [shared managed edit operation](PATCH-BRIDGE.md).
When `code-feedback` is loaded, before/final snapshots and formatting share the
patch mutation window. Bounded, stale-checked diagnostics run after its queues release.
The local CLI bridge is enabled by default on the tested
Pi 0.85.1 / embedded Bun runtime. It grants trusted local Bash descendants Pi's
patch authority; it is **not** a sandbox-preserving boundary. The temporary
`apply_patch` executable accepts one patch argument or stdin and waits for the same
managed operation, including formatter settlement. Bash renders saved child diffs
and feedback as one native-style `apply_patch via bash` view per Bash invocation,
including on failure. Shell output remains separate. Independent
started/settled session records retain bounded before-to-final evidence; an
interrupted start is shown as an unknown outcome, never automatically retried.
See [authority, limits, and usage](PATCH-BRIDGE.md#stage-4-local-executable).
See [persistent rendering and validation](PATCH-BRIDGE.md#stage-5-persistent-child-operation-rendering).

## Choosing a patch route

- Prefer the **native `apply_patch` tool** for directly authored patches.
- Use the **`apply_patch` executable inside managed Bash** for patches generated
  by Python, scripts, or pipelines. Both routes use the same edit pipeline.
- The executable accepts one patch argument or stdin. Python can use
  `subprocess.run(["apply_patch"], input=patch, text=True, check=True)`.
  Paths resolve from the client's actual cwd, including a subprocess-specific cwd.
- A zero CLI exit means the mutation was fully applied, not that formatting,
  diagnostics, or subsequent tests succeeded. Formatting has settled before the
  CLI returns; inspect the separate feedback statuses. Existing feedback scope
  still applies: files outside the session project root or in excluded directories
  are not automatically formatted just because a patch changed them.

## Scripted exact replacements: `apply_edit`

When the `edit` tool is active, managed Bash also provides `apply_edit`. It is
the `edit` tool's engine (`src/edit-operation.ts`) for many files at once, and
takes JSON as one argument or on stdin, with the `edit` tool's entry fields:

```json
[{"path": "src/a.rs", "edits": [{"oldText": "HashMap::new()", "newText": "HashMap::default()", "replaceAll": true, "expectedCount": 3}]}]
```

- Same planner and failure messages as the `edit` tool (ambiguity with line
  numbers, closest candidates on a miss, overlaps). Unknown fields are rejected.
- Entries naming the same file, directly or through a symlinked directory, are
  merged and planned together; their messages cite `files[i].edits[j]`.
- All-or-nothing across files: every file is read and planned inside the
  mutation window, new contents are written beside the targets, and then all
  are swapped in with `renameat2(RENAME_EXCHANGE)` (`src/swap.ts`). Any failure
  swaps the earlier files back.
- Compare-and-swap: each swapped-out inode must be the one that was read (same
  inode, mtime, and size). If another process wrote a file in between, the
  request is rolled back and the other writer's content stays.
- Same mutation window as `apply_patch` (`src/managed-mutation.ts`): formatter
  and diagnostics, receipts, session records, and an `apply_edit via bash` diff view.
- Exit status: 0 applied, 1 rejected or not fully applied, 2 usage or bridge
  failure (bad JSON, inactive `edit` tool, no bridge). `apply_edit --help`
  prints the format.
- A symlinked file is edited where it lives, and the link stays a link.
  Read-only, non-regular, and non-UTF-8 files are refused.

`apply_patch` updates use the same exchange and check. A patch that updates
one file twice through different paths (a symlinked parent) is therefore
rolled back instead of silently losing the first update.

The name avoids `/usr/bin/edit` (ex-vi). Each executable follows its own native
tool: `apply_edit` needs `edit`, `apply_patch` needs `apply_patch`.

## Declared files: Bash `files`

Commands that write files themselves (`ast-grep -U`, `comby -i`, `sed -i`,
scripts, generators, `cargo fmt`) declare those files, and their changes then
get the same treatment as a native edit:

```json
{ "command": "ast-grep run -l rust -p 'HashMap::new()' -r 'HashMap::default()' -U crates/", "files": ["crates/**/*.rs"] }
```

- Declare what the user should review, and leave out throwaway files, logs,
  caches and build output. Files in `/tmp` are usually throwaway, but can be
  declared when their diff is worth reviewing, such as test code.
- `files`: paths or globs relative to the working directory. Globs are
  `rg --files -g` globs: `.gitignore` applies, hidden files are included,
  `.git` is not, and `!glob` excludes. A literal path is taken as given, even
  if ignored; a directory means its non-ignored files; a path that does not
  exist yet is a file the command may create. Globs may not leave the
  working directory (`..`, `/`): declare a directory or a literal path.
- `format` (default `true`): `false` leaves the bytes exactly as the command
  wrote them (generated output, fixtures).
- Before the command, the declared files' queues are taken (native edits to
  them wait; `apply_edit`/`apply_patch` run by the command itself borrow the
  queues) and each file is snapshotted with a btrfs reflink: metadata only,
  any size. Off btrfs (tmpfs, another filesystem) snapshots are copies, up to
  16 MiB per file and 128 MiB per call; beyond that a change is still
  reported, without its before content.
- After the command, whatever its outcome (exit status, failure, timeout,
  abort), the declaration is expanded again (new matches are created files)
  and each path is compared: an unchanged `(inode, size, mtime, ctime)` means
  an unchanged file, otherwise the bytes decide. Renames are a delete and a
  create. code-feedback formats the changed files (unless `format: false` or
  the call was aborted), announces them to language servers as one batch, and
  diagnoses them after the queues are released.
- One `files via bash` diff view (before → final) appears under the Bash
  output, with the command's outcome in its header. Its background, diff
  included, matches the command's status: red when it exits non-zero, times
  out or is aborted. Binary, oversized and
  symlink changes are listed with sizes and hashes or link targets. The
  model reads a summary and the diagnostics after the shell output.
  Started/settled records (`tool: "bash"`) let reload and resume render the
  saved diff without reading current files.
- Limits: writes to undeclared files are not captured; other programs
  writing declared files during the call are attributed to it; more than
  2,000 matched files refuses the call before the command runs; there is no
  rollback. Snapshots live in `~/.cache/pi/bash-files/` while the call runs.
- From codemode, the script receives Pi's structured Bash result plus
  `declared_files`: `{compared, changed: [{path, change}], complete,
  formatting, diagnostics, report}`, where `report` is the text the model
  would read. The diff view is drawn inside the codemode box.

## Codemode: nested edits are drawn in its box

Pi keeps no results for the calls a codemode script makes, so their diffs
would never be seen. The views of nested `edit`, `write` and `apply_patch`
calls (each with the tool's own renderer: diff, code feedback, errors) and
of nested Bash calls that changed files are saved in the codemode result's
details and drawn inside the codemode box, below the script's output: live
while the script runs, and after a resume. Codemode's box is drawn by
rich-tools (`renderShell: "self"`, same frame and colours as Pi's), so
each view spans its full width; a failed nested call is a red band. Limits: 192 KiB per saved view and
1 MiB per script; beyond that the path and the tool's text are kept. A
nested `write` shows its diff live only, like a direct `write` (its before
state is an in-memory snapshot).

Without `files` (or with an empty list), Bash behaves exactly as before.

The bridge requires project trust and an active native patch or edit tool.
Use `pi --no-patch-bridge` to disable it; `--patch-bridge` remains accepted but
is no longer necessary. The opt-out wins if both flags are supplied.
It is session-local, not a global installation. Abort, timeout, parent
completion, and reload revoke admission and drain accepted work before parent
finalization. A background descendant cannot submit after its parent completes.
A lost reply may follow a committed edit: inspect receipts and files, **do not
automatically retry or fall back to standalone writes**.

Bridge operations do **not** dispatch arbitrary extensions' native
`tool_call`/`tool_result` hooks. Disable the bridge if a safety policy depends
on those hooks. Do not forward bridge environment variables or its launcher PATH
to workers, remote processes, containers, or sandboxes. This is trusted local
coordination, not sandbox confinement or crash atomicity. In-place updates
detect another writer between read and commit; creates, deletes, moves, and
writes after the commit are not protected.

Run the complete patch acceptance suite with:

```fish
npm --prefix rich-tools run test:patch-acceptance
```

The exchange is a `bun:ffi` call into libc, with no `rename(2)` fallback.
Tests that commit file updates live in `scripts/bun/` and run on Pi's own
embedded Bun: `BUN_BE_BUN=1 pi test ./scripts/bun/` (part of `npm test`).
Bun's `node:test` has no `t.mock` or `module.registerHooks`; use `mock.module`
from `bun:test` there.

See the [stage-6 evidence and limits](PATCH-BRIDGE.md#stage-6-acceptance-validation).
Production extension changes require `/reload`; the integration tests start
fresh isolated Pi processes and therefore test the files on disk immediately.

## Tools and rendering

One Pi extension for rich model-facing tools and richer built-in tool rendering:

- model-aware tool profiles: all models use `bash` instead of `read` for text files. OpenAI-family models, including open-ended numbered GPT releases such as `gpt-6`, also use `apply_patch` instead of `edit` / `write` and shell commands instead of `grep` / `find` / `ls`. Other families keep those native tools.
- `web_search`: searches the web through Kagi Search, with result workflows, lenses, filters, personalizations, pagination, and optional inline extraction.
- `view_image`: exposes image files directly, only when the active model supports vision. It is a sequential tool, so Pi runs a batch that contains it in order: a command that renders the image, sent in the same response, finishes first. `analyze_image` works the same way.
- `analyze_image`: replaces `view_image` for text-only models. Requires `path` and `prompt`, and returns text analysis from `zai/glm-5.3-flash`. Uses the session's model registry for provider routing and authentication. Override the model/provider and image preparation settings in `~/.pi/agent/vision-config.json`; an unavailable model produces an error rather than silently switching providers.
- `apply_patch`: grammar-constrained patch-envelope edits on capable OpenAI models, with a JSON
  function-tool fallback elsewhere and Pierre diff previews. Historical calls are normalized during
  replay so existing sessions remain resumable.
- Historical `read` results retain their Pierre line-numbered code view with syntax highlighting.
- `write`: Pierre create/update diff preview.
- `edit`: owned exact-replacement implementation (`src/edit-tool.ts`). Entries accept
  `replaceAll` (every non-overlapping occurrence) and `expectedCount` (required occurrence
  count). Matching stays literal against the original file and all-or-nothing. Failures name
  lines: ambiguous matches list occurrences, misses list close candidates (indentation- or
  whitespace-insensitive hints only), overlaps name both entries. Success lists replacement
  lines per entry. It runs on the same engine as `apply_edit`: planned inside the file queue,
  committed by the atomic compare-and-swap, formatted by `code-feedback` before the queue is
  released, diagnosed after. `details` keeps Pi's numbered `diff` (the agent's change, before
  formatting), `patch` and `firstChangedLine`, and adds the mutation and feedback outcomes.
  Failures, and strict diagnostic errors, are `isError` results that keep these details.
  Non-UTF-8 files are refused instead of having their bytes rewritten.
- `write` / `edit` / `apply_patch`: renders `code-feedback` directly on the settled edit surface beneath the preview.
- `bash`: uses provenance-aware shell analysis to render exact supported file and environment reads, lists, path-stream filters, searches, source ranges, result limits, literal printed section headings, narrow directory-qualified `wc` and `ls` wildcard operands, and nested `&&` / `||` exit-status branches as `Exploring` / `Explored`; `cd` and `pwd` only provide path context and do not add tree rows.
- `bash`: nu's `open`, `ls`, `lines`, `first`, `skip`, `where $it =~ …` and the like are drawn as the reads, lists and searches they are (`open a.rs | lines | skip 9 | first 5` is `Read a.rs:10–14`). Other operations that only reshape the data keep their own text: `Read package.json (get version)`. A read whose value nu discards (`open a; open b` prints only `b`) is not summarized. nu gets no color PTY, as it draws no tables on a terminal without a size.
- `bash`: an exploration whose exit status 1 only means that `rg`, `grep` or `git grep` found nothing is not drawn as an error: the search says `(no matches)`. Red is left for real errors: any other status, an error message in the output, or a command with hidden errors (`2>/dev/null`) that may have failed instead.
- `bash`: visually coalesces adjacent exploratory bash calls into one UI block, including resumed session history, without changing stored tool history or model context.
- `bash`: captures TTY colors for the live UI through a PTY, then strips ANSI/PTY artifacts from tool results and full-output logs before they can reach model context.
- `bash`: squashes binary-looking output lines and visualizes terminal control characters instead of letting them leak into the TUI/model context.
- `bash`: appends the structured `exitCode` to model-visible output, while keeping the TUI view compact.
- `bash`: passes Pi's structured result (`{output, truncated, exit_code, …}`) through its output hooks, with colour-PTY artifacts and ANSI escapes removed from `output`, so codemode scripts get data, also for non-zero exits.
- `bash`: runs tool commands through `/bin/bash`, regardless of the user's login shell, unless the call asks for `shell: "fish"` or `"nu"`. The parameter offers the shells found in `/usr/bin` when the extension loads, and is absent when there is only Bash. fish and nu start without the user's configuration, like `bash -c`. Their calls show `Ran in fish …`, or `Explored` when they only read. `$SHELL` stays `/bin/bash` for programs that start a shell themselves.
- `bash`: the command text travels in an environment variable, removed before it runs, so its own `pgrep -f` and `pkill -f` do not match the shell that runs it.
- `bash`: in Bash, when an inline Python script (`python3 - <<EOF`) or `apply_edit` fails, the rest of the command does not run, and the output says so. Failures handled by `||`, `&&`, `if` or `!` continue as usual, and other failing commands never stop the call. Scripts inside a subshell or piped into another command (`| tail`) are not covered. fish has no such stop; nu itself stops at the first external command that fails.
- `bash`: keeps only the last visible frame of a line redrawn with `\r` (progress bars), in the model's text, the saved full output and the TUI.
- `bash`: a timeout kills the command's process group, background jobs included; the error says so and points to `setsid -f`.
- `bash`: defaults commands to a 300-second timeout while preserving explicit timeouts; when a timeout is explicitly passed, normal Bash command rows show a right-aligned live `runtime / timeout` status only after 30 seconds, and retain `Took …` only for calls that ran at least that long.
- `bash`: uses PTY/color capture only for complete, exact, read-only shell analyses; uncertain or side-effecting commands run in plain non-interactive mode to avoid unbounded TTY spinner/control output.

- Collapsed views follow Pi's built-in 10-line preview behavior; `read` counts rendered terminal lines, and expanding the tool row shows the full rendered content.

Pi currently customizes built-in tool rendering by re-registering the tool name. This extension does that with delegating overrides: it starts from Pi's own `createBashTool`, `createReadToolDefinition`, `createWriteToolDefinition`, and `createEditToolDefinition`, preserves their argument metadata and operational guidance, and replaces rendering. Bash gets a shorter prompt summary. Its execution first applies the documented default timeout when needed, then delegates to Pi through a small spawn hook for PTY color capture.

For replay compatibility, historical `patchText` and `operations[]` arguments are converted to the
current patch-envelope shape before provider serialization. Pi 0.82.1 also preserves historical
`fc_*` item IDs when it
reserializes a call as `custom_tool_call`; the extension omits only those incompatible item IDs while
retaining `call_id`, so matching tool results and the rest of the session history remain unchanged.

`write` previews are snapshotted from the `tool_call` event before Pi's original `write` implementation runs; the snapshot is only used for rendering the diff preview.

Performance notes:

- Payloads and write snapshots use one shared bounded LRU cache for all three tools.
- Pierre's own highlight/row caches are reused across all rendered default-tool diffs and bounded
  by both entry count and estimated retained bytes (24 MiB for highlights, 32 MiB for rows).
  Override those byte budgets with `PI_RICH_TOOLS_PIERRE_HIGHLIGHT_CACHE_MAX_BYTES` and
  `PI_RICH_TOOLS_PIERRE_ROW_CACHE_MAX_BYTES`.
- Collapsed `read` previews count rendered terminal lines with a lightweight width scan and only materialize the first 10; collapsed new-file `write` previews only build/highlight the first 10 content lines.
- Large write diffs are skipped instead of reading or diffing huge files.
- Syntax highlighting (`src/syntax-highlight.ts`) uses `@pierre/highlights`: WebAssembly lexers
  for about 190 languages, synchronous and in Pi's process. Each side of a diff is tokenized as one
  document, so multi-line comments and strings colour correctly, and the first frame is already
  coloured (about 5 ms for a dense 1,100-line diff). Token kinds map onto Pi's nine syntax colours.
  Slang (`.slang`, `.slangh`) uses the HLSL lexer; HLSL also covers `.hlsli`, `.fxh`, `.usf` and
  `.ush`. Bash commands in tool calls use the same lexer, plus a few rules of their own for
  command position, assignments, flags and `$` expansions.
- Tree-sitter remains only for shell-command analysis, with the Bash grammar. fish and nu have small
  parsers of their own (`src/shell-analysis/fish.ts`, `nu.ts`) that produce the same syntax tree, and
  refuse what they do not fully understand: blocks, closures, substitutions, lists. The tests compare
  their reading of words, builtins and selections with the installed shells.
- Shell analysis runs in one persistent Node worker. Streaming extension handlers await the
  worker without blocking Pi's event loop, while renderers consume only settled cached analyses
  and retain their last stable frame. The worker batches session restoration, deduplicates
  requests, and fails conservatively to plain rendering without output suppression or a color
  PTY. Set `PI_RICH_TOOLS_SHELL_ANALYSIS_NODE` to choose its Node executable or
  `PI_RICH_TOOLS_SHELL_ANALYSIS_WORKER_TIMEOUT_MS` to change its 5-second timeout.
  `shellAnalysisServiceStats()` reports worker restarts, timeouts, crashes, and non-cacheable
  transport fallback batches/jobs alongside normal activity and cache counters.

## GPG prompts in Pi

When a command started by Pi's Bash needs a GPG key, such as `git commit` with
signing on, Pi asks for the PIN or passphrase in the editor's place. It shows
the command that needs the key and GnuPG's own text, with the attempts left on
a smartcard. Everything else keeps the `pinentry-gnome3` prompt.

Needs `socat` and this line in `~/.gnupg/gpg-agent.conf`, instead of the current
`pinentry-program`, then `gpgconf --reload gpg-agent`:

```
pinentry-program /home/aussetg/.pi/agent/extensions/rich-tools/bin/pinentry-pi
```

- The secret goes from the dialog to gpg-agent over a private socket. It is not
  logged, saved in the session or shown to the model.
- Each PIN sent is one the user typed: nothing is remembered or sent again. A
  smartcard locks after a few wrong ones, so when the prompt opens while the
  user is typing, it ignores keys until they pause for a second.
- The Bash timeout stands still while the prompt is open, and the prompt itself
  never expires. A `timeout` inside the command still counts.
- Escape cancels: signing fails at once. When the command is killed, the prompt
  closes.
- SSH keys served by gpg-agent still ask on the desktop: ssh does not pass on
  where it was started.

## Kagi authentication

Put the API key in `~/.pi/agent/kagi.json`:

```json
{ "apiKey": "..." }
```

`KAGI_API_KEY` is used as a fallback. Set `KAGI_CONFIG_FILE` to use a different config file.
