# Patch operation and CLI bridge

Status: **stage 6 validated, including live post-reload checks; bridge now enabled by default in trusted projects with an active native patch tool**.

## Bash `files`: the command as a managed mutation

A Bash call that declares `files` is one more child operation of that call,
like an `apply_edit` request, except that its mutation step is the shell
command itself (`src/declared-files.ts`). Usage is in the README.

```
expand (rg) ─► take queues ─► reflink stash ─► started record ─► shell + bridge children (lease) ─┐
   ┌─────────────────────────────────────────────────────────────────────────────────┘
   └► expand again ─► compare ─► format + one LSP batch ─► preview ─► drop stash ─► release ─► diagnose ─► receipt
```

- **Before state.** `copyFile(COPYFILE_FICLONE_FORCE)` into
  `~/.cache/pi/bash-files/<pid>-*/`, on the same btrfs filesystem as projects
  under the home directory: 2,001 files including a 64 MiB one take about
  60 ms, the 64 MiB clone alone 0.15 ms, with every extent shared. `EXDEV`
  or `EOPNOTSUPP` (tmpfs, another filesystem) falls back to a bounded copy.
  Symlinks are mirrored as symlinks. Stashes of dead processes are removed
  on first use; the stash root is never part of a declaration.
- **Change detection.** `(dev, ino, mode, size, mtime_ns, ctime_ns)` equal
  means unchanged: with the kernel's multigrain timestamps, 20,000 same-size
  in-place writes right after a `stat` all changed the key. Otherwise the
  SHA-256 of the snapshot and of the file decide, so a rewrite with identical
  bytes is no change. Only changed files are read.
- **Feedback.** The participant contract gained `tool: "bash"`,
  `format?: boolean` and `tasks[].snapshotPath` (`null`: did not exist):
  code-feedback reads the before state from the snapshot with its usual
  bounds. `begin()` runs after the command, still inside the window; its
  cached before-diagnostics are still those of the old content, because
  language servers learn about disk changes only through code-feedback.
  The participant receives the Bash call's own signal, not the bridge
  controller's (which aborts on every parent exit): only a real abort
  cancels formatting and diagnostics. Changes whose before state was not
  kept get no formatter or diagnostics.
- **Queues.** All matched files and missing literal paths are taken in
  sorted order for the whole command. Native edits wait. The call's own
  bridge children get a `QueueLease`: the held keys are served by a private
  per-call queue instead of Pi's, so `generate | apply_edit` on a declared
  file serializes with its siblings instead of deadlocking on its parent.
- **Outcomes.** Expansion, the match limit, the queue wait, the stash and
  the started record fail before the command runs: the call errors with
  "The command did not run." and leaves no record. After the command runs,
  every failure becomes part of the receipt and the command's own result
  is returned or rethrown unchanged. `applied` means every path was
  compared (zero changes included); `unknown` names the paths that could
  not be. The receipt carries `command: {exitCode?, matched}`; a timeout or
  abort is `interruptedBy`.
- **Rendering.** `files` joins the header title (`apply_edit + files via
  bash`); the command outcome (`exit 3`, `timed out`, `aborted`) is in the
  header status. The declared-files diff replaces children's diffs of the
  same paths: its snapshot predates them, so it is the true net change.
  More than eight preview omissions are grouped by kind when collapsed.
  Receipts cut at 128 results now say how many are not listed.
- **Colours.** One background per view, diff included, matching return
  statuses: red when a child did not fully apply (its executable exits
  non-zero), a declared-files command failed, or an operation never
  settled. Formatting and diagnostics never change it. Pierre diffs take a
  `canvas` (`success` or `error`, from the call's `isError`, also for native
  `edit`/`apply_patch` results); on the error canvas, deletion rows use
  `deletionOnErrorBg`, additionRowBg mirrored, so they stay distinct.
- **Codemode.** Nested calls (`ctx.executeTool`) have no transcript result.
  `src/nested-tools.ts` collects, per codemode call, the receipts of its
  nested Bash calls and the views of its nested `edit`/`write`/`apply_patch`
  calls (arguments and final result, 192 KiB each, 1 MiB per script), and
  saves them in the codemode result's `details.piNestedViews` (never sent to
  the model). A codemode renderer wrapper (`pi.registerToolRenderer`) draws
  them inside the codemode box below its own result: from memory while the
  script runs, from details after a resume. The wrapper switches codemode to
  `renderShell: "self"` and draws Pi's frame itself (pending/success/error
  colour, `outputPad`), because views drawn inside Pi's padded box cannot
  reach its edges. Views keep their own padding rows; where two blank rows
  of one colour meet, one is kept. Restore treats those receipts as
  delivered, so their records draw no separate fallback cards; if the
  codemode result was never saved (a crash), the records still show as
  fallback cards. The Bash tool_result hooks pass `structuredContent` on
  (replacing `content` alone drops it), adding `declared_files` for scripts.

The bridge flag does not gate `files`: with the bridge off, the Bash call
uses a detached invocation (receipts, records, cancellation, no socket).

```fish
npm --prefix rich-tools run test:bash-files
```

`scripts/bun/declared-files.test.mjs` covers parameters, rg expansion
(.gitignore, hidden files, exclusions, literals, refusals, the limit), all
change kinds with a verified reflink, the copy fallback and its limit, the
feedback batch and snapshot reads, failure and abort, refusals, queues and
the lease, rendering and receipt validation, and the Bash `run()` path.
`scripts/bash-files.integration.mjs` runs installed Pi offline with real
`ast-grep -U` + rustfmt, `comby -i`, `sed -i`, Python (create, delete,
rename, undeclared write), `cargo fmt`, `format: false`, exit 3, a timeout,
an `apply_edit` child, the match limit, a native edit during the call, an
abort, and restores from a full session and from records only.

Live session after `/reload`, in a disposable directory inside the trusted
project: `sed -i` with Ruff formatting (once a `ruff.toml` existed; without
one, "no configured formatter"), a Python script creating, deleting and
renaming files, a TypeScript type error reported by the language server on
the changed line, `format: false` keeping the SHA-256, exit 3 and a 2 s
timeout still reporting changes, an `apply_edit` child, a native `edit`
started 0.7 s into a 3 s call (it waited 2.3 s and stayed out of the call's
diff), and the match-limit refusal (no command, no record). A setup command
run in parallel with a declared-files call was attributed to it, as the
documented limit says.

## apply_edit and the native edit tool: one exact-replacement engine

Three layers, shared with `apply_patch` except for parsing and planning:

```
apply_patch text ─► patch envelope ─► applyOperations (hunks, create/delete/move) ─┐
apply_edit JSON  ─► parseEditFiles ─┐                                               │
edit tool call   ─► one file      ─┴► executeEditOperation (edit-plan planner)   ─┼─► swapIn ─► format ─► preview/receipt
                    └──────── runManagedMutation (src/managed-mutation.ts) ────────┘
```

- **Native edit tool.** `src/edit-tool.ts` calls `executeEditOperation` with one
  file. Formatting therefore runs inside the file queue, before the tool
  returns, instead of in code-feedback's `tool_result` hook after the queue is
  released. The tool announces its call ID in the feedback discovery
  (`discoverPatchFeedback`); code-feedback then skips its own hooks for that
  call. Pi's built-in `edit`, which announces nothing, keeps the hook path.
  Failures and strict diagnostic errors are returned as `isError` results
  (Pi ≥ 0.99), so `details` keep the mutation and feedback outcomes. The
  native `apply_patch` tool does the same; partial patches are not errors.
- **Symlinks.** The engine follows a final-component symlink (a chain, up to
  40 hops) and edits the file it names; the link stays a link. Directory
  symlinks stay in the path. A dangling link is “File not found”.

- **Frame.** Protocol version 2: `{version, capability, requestId, tool, input}`,
  where `tool` is `apply_patch` or `apply_edit` and `input` is the submitted text;
  `patchHash` is its SHA-256. A version mismatch says to `/reload` Pi.
  Receipts and records carry `tool` (absent means `apply_patch`).
- **Client.** `src/patch-bridge/client.mjs` only sends bytes and prints the reply.
  The server validates everything, so a client on disk can never disagree with
  a running server about what is valid. `{ok: false}` always means nothing ran
  (exit 2); a started request answers `ok: true` even after an internal error.
- **Admission.** One table (`TOOL_GATES` in `protocol.ts`) maps each executable
  to its native tool: `edit` for `apply_edit`, `apply_patch` for `apply_patch`.
  The gate is checked before admission, before execution and inside the file
  queues. Edit JSON is parsed at admission, so shape errors run nothing.
  Trust, capability, lifetime and bounds are unchanged; the JSON text counts
  against the same 256 KiB / 2 MiB-per-invocation budgets.
- **Planning.** `src/edit-operation.ts` groups entries by canonical path (the
  queue key), so aliases of one file are planned together and labelled
  `files[i].edits[j]`. Inside the window it reads each file through one
  descriptor (identity from `fstat` before reading) and runs `src/edit-plan.ts`,
  the `edit` tool's planner. Any failure rejects every file.
- **Commit.** `src/swap.ts`: all new contents are written to siblings first;
  then each is exchanged with its target by `renameat2(RENAME_EXCHANGE)` (via
  `bun:ffi`). The sibling then holds the replaced inode, which is the backup;
  exchanging again is the rollback. If the replaced inode differs from the one
  read (dev, inode, mtime, size; not ctime, which the exchange itself updates),
  everything is swapped back. `apply_patch` updates use the same `swapIn`
  inside the existing journal, replacing the reflink backup and `rename(2)`.

Scenario coverage: `scripts/bun/apply-edit.test.mjs` (shape, semantics, mode,
BOM and line endings, multi-file atomicity with unchanged content, inode and
mtime, merging through aliases, symlinked files and link chains,
dangling/binary/directory targets,
compare-and-swap against an in-place append and an editor-style rename,
exchange failure mid-commit, temp write failure, the `apply_patch` update
check, CLI exit codes, tool gating, queued cancellation by parent exit, lost
reply with request-ID deduplication, records and rendering, launcher cleanup)
and the `edit` scenario of `scripts/patch-bridge.integration.mjs` (installed
Pi: nested cwd, formatter settlement before return, rejected multi-file
request, `apply_patch` refused while only `edit` is active, records, rendering).
Reload uses the shared server lifecycle already covered by the `reload` scenario.
`scripts/bun/edit-tool.test.mjs` covers the native tool (Pi's exact built-in
`diff`/`patch`, inode replacement, symlinks, `isError` results, formatting
inside the call, strict errors). `scripts/patch-feedback.integration.mjs`
runs it in installed Pi beside `apply_patch`, in both registration orders,
and asserts one formatter pass per file: with code-feedback's managed-call
skip disabled, it fails deterministically.

Tests that commit file updates run on Pi's embedded Bun
(`BUN_BE_BUN=1 pi test ./scripts/bun/`, part of `npm test`), as does
`code-feedback/tests/bun/patch-feedback.test.mjs`.

The exchange is not a durability mechanism: as before, there is no fsync or
crash recovery. A crash between exchanges leaves the displaced originals as
hidden `.name.pi-*.tmp` siblings.

The shared protocol is `src/patch-bridge/protocol.ts`, not `.mjs`: Pi's
`/reload` re-evaluates `.ts` modules through jiti, but a natively imported
`.mjs` module stays cached for the life of the process. The first live
`apply_edit` call ran a reloaded server against the old patch-only protocol
and was refused (exit 2, nothing written). The client runs it with
`/usr/bin/node`'s built-in type stripping (Node >= 22.18), so it keeps to
erasable TypeScript syntax.

## Stage 6: acceptance validation

Validated on CachyOS with installed Pi **0.85.1**, embedded Bun **1.3.14**,
Node **22.23.2**, and Python **3.14**. The live-session tests used the extension
version the user had reloaded before validation. Newly edited source was first
tested in fresh processes, then checked in the live session after the user
reloaded again. Source changes do not replace an already loaded extension until
`/reload`.

### Decisive scenarios

| Scenario | Evidence |
|---|---|
| Python generates several patches | Live: four argument/stdin calls, each followed by an exact formatted-file assertion. Installed Pi: three sequential generated edits in a nested cwd. |
| Next command reads formatted output | Live Ruff and gofmt output matched immediately after return. The isolated formatter deliberately delays its write; subsequent reads still see the settled result. |
| Two Bash calls overlap | Live: a two-parent rendezvous followed by ten edits per parent to different lines of the same Go file, with no lost changes. Installed Pi repeats five edits per parent with correct receipt attribution. |
| Patch succeeds, tests fail | Live: an intentional failing unittest leaves the formatted edit and applied receipt intact while Bash fails. Installed Pi also preserves applied receipts through shell exit 17. |
| Stdout is redirected or overwhelmed | Live and installed Pi redirect CLI output and emit a 90 KiB line. Bash truncation metadata and saved child diffs remain available. |
| Cancellation while queued, applying, and formatting | Installed Pi holds a real file queue and aborts the waiting agent; no late write occurs after release. A test-only progress observer aborts between commit writes, observes the first write, and verifies rollback. Separate abort/deadline/parent-exit tests drain a TERM-ignoring formatter after it writes. |
| Client disappears after submission | Live: terminate an accepted local client without resubmitting. Installed Pi: kill the real CLI while it waits for a deliberately delayed formatter; final content and the single receipt survive. |
| Background descendant submits after parent completion | Live and installed Pi release the descendant's gate only after its originating Bash call has finalized. It receives exit 2; no target is created. |
| Reload/resume restores evidence | A real `ctx.reload()` cycle restores completed and interrupted receipts, removes the old endpoint, and issues a new bridge generation. Fresh-process restores cover full sessions, terminal records without parent results, and a started-only prefix with an explicitly unknown outcome. |
| Workers and unsupported contexts | Unwrapped Pi Bash, `pi.exec`, and a real Node worker receive no usable bridge. A restricted local client with `NoNewPrivs` is rejected. Disabled, untrusted, and inactive-tool cases strip inherited credentials. Live inspection confirms bridge credentials are not installed in the parent Pi process environment. |

The workflow agent launch specification was also inspected: its `/usr/bin/env -i`
command constructs a fixed environment without bridge credentials or the launcher
PATH. No privileged workflow run, remote host, container, or VM was launched for
this acceptance pass. Worker tests establish absence of delegated authority, not
resistance to deliberate same-user credential theft or socket delegation.

The applying-cancellation test injects cancellation at an observed commit
boundary; it does not replace the mutation or rollback implementation. The
started-only restore uses a valid saved-session prefix, not a machine-crash
experiment. There is no new power-loss or crash-recovery guarantee.

### Results and repeatability

- **318** rich-tools package tests passed.
- **248** code-feedback package tests passed in a standalone run.
- Both package typechecks passed.
- **87** combined patch acceptance tests passed, including native-operation,
  feedback, peer-probe, transport, rendering, and installed-Pi integrations.
- All **15** production bridge scenarios passed **five consecutive runs**.
- Live session persistence was audited: **32 started / 32 settled records**,
  comprising **29 applied, 1 partial, and 2 rejected** operations. All matched
  their parent Bash receipts exactly; **29** reported completed formatting.
  Downstream failures and output truncation retained their independent metadata.
- After the user's final reload, **four additional live patches** confirmed
  immediate formatting for tracked files and the corrected scope explanation
  for external and excluded-directory targets. The old endpoint was gone and
  the new receipts had a different bridge generation. All **36 started / 36
  settled records** matched their parent receipts. History reconstruction from
  saved records still passed after deleting the disposable target files;
  parent receipts suppressed duplicate cards, and a started-only projection
  remained unfinished rather than acquiring a guessed terminal outcome.

All eleven retained disposable workspaces from this acceptance pass were removed.
No further runtime source changes were needed after the final reload.

An initial concurrent run hit two timing-sensitive assertions in
`code-feedback/tests/workspace-diagnostics.test.mjs`: the native workspace-pull
timeout count and per-file timeout/client state. Both reproduced from an untouched
`HEAD` archive (`dae0f60621482e29f4cd274c519493f95d3c57ca`), including
`0 !== 1` and `ready !== stopped`. The full current suite passed without the
competing package/integration runs. These unrelated timing issues were not
silently relaxed or fixed as part of the bridge.

The live checks found one misleading explanation: edits outside feedback's
tracking scope said “No net text changes.” That explanation now names the
tracking-scope exclusion, with a regression test. Bridge guidance now also checks
project trust before advertising the executable and explicitly states lifecycle,
independent outcomes, hook limitations, and lost-response handling.

Run from the extensions directory:

```fish
npm --prefix rich-tools run typecheck
npm --prefix code-feedback run typecheck
npm --prefix rich-tools test
npm --prefix code-feedback test
npm --prefix rich-tools run test:patch-acceptance
```

For repeated installed-Pi checks:

```fish
for attempt in (seq 1 5)
    node --test rich-tools/scripts/patch-bridge.integration.mjs; or break
end
```

When launching tests or workers from a managed Bash invocation, first remove
`PI_PATCH_BRIDGE_*` and its launcher directory from the child environment. The
installed-Pi runners use explicit isolated environment allowlists; they never
copy the live session's capability. `BRIDGE_KEEP=1` retains their temporary
reports and session files. These tests make no paid model requests and mutate
only disposable workspaces.

Live formatting tests need a disposable directory **inside the trusted project**:
an unrelated `/tmp` directory intentionally falls outside feedback's tracking
scope. Do not broaden project trust merely to make a formatter test pass.

## Stage 5: persistent child-operation rendering

Bridge operations render under their actual Bash call as one **display-only
native patch view**, headed `apply_patch via bash`. It reuses the native
`renderApplyPatchCall()` / `renderApplyPatchResult()` functions, rather than
manufacturing tool events or session tool calls. The existing Pierre
diff renderer and one shared `code-feedback` panel display **before-to-final** changes,
including formatter writes before success, failure, or cancellation. These are
observations of the target paths during the coordinated edit window—not proof
that an external process made no simultaneous changes.

`src/patch-preview.ts` captures optional bounded evidence before mutation and
after formatter settlement, while file queues remain held. Read-only diagnostics
run afterward. Rendering never reads current target files. Repeated edits and
directory aliases collapse to net path changes; moves appear as deletion of the
old path and creation of the new one. Failed requested operations are listed
separately. Missing, unreadable, non-regular, binary, or oversized evidence is
explicitly omitted rather than guessed. A final-component symlink is not read
for preview capture.

The Bash renderer preserves shell output and truncation notices, while child
progress and saved receipts use a separate structured field. Concurrent requests
retain separate progress identities in expanded views. Patch-bearing calls are removed from exploratory
coalescing and cannot suppress their output. Expanded views include operation ID,
cwd, patch hash, settlement time, saved diffs, and feedback. Routine phase statuses
and receipt metadata live in the expanded audit section; errors, interruptions,
pending diagnostics, and missing evidence remain visible when collapsed.
Native diff folding controls expansion, without an additional per-receipt crop
that could hide feedback. Raw CLI stdout remains
ordinary shell output; it is not parsed or suppressed as a trusted event stream.

Receipts within one Bash invocation share one header and one feedback panel.
The latest diagnostic locations per file replace older ones; formatter changes
and failures remain visible without repeated identical formatter rows. Each move
result retains its source path separately from its destination, so both paths lose stale diagnostics
even when diff/feedback evidence is omitted. Saved previews supply source-path
evidence for older receipts when available.
Saved diff segments remain separate observations, not a fabricated aggregate net diff:
old receipts do not prove full-content continuity between operations. Relative
paths resolve against each receipt's cwd before display, so equal filenames in
different directories remain distinct. Different Bash parents retain their own
shell output and attribution.

`src/patch-bridge/records.ts` stores versioned `rich-tools:patch-operation-v1`
custom session entries through Pi's `appendEntry()`:

- **started**: identity and timestamp, appended before patch execution; if the
  append throws, the request does not execute.
- **settled**: bounded mutation result, final diff evidence, and feedback,
  appended before replying to the client. An append failure cannot erase an
  applied mutation; a warning remains in the CLI and Bash receipt.

These are independent of the final Bash tool-result entry. Normal results also
carry receipts in `details.piPatchBridge`, including on errors, abort, or stdout
redirection. If a parent result presents a receipt, the independent entry renders
no duplicate card. If no parent receipt is available, the latest independent
records from the same parent share one native-style fallback view, with originating
Bash IDs in its expanded audit. A start without a settled record
says **outcome unknown; files may have changed**.

Projection is session-local and rebuilt from the selected branch on startup,
tree navigation, compaction, and agent completion. Restoring an older branch does
not borrow terminal evidence from an abandoned branch. Compaction-retained tool
results remain self-contained. Records outside the visible compacted context
stay in session history; this does not inject them back into model context.
Old stage-4 mutation-only receipts remain readable, with an explicit missing-diff
notice. Rendering saved records does not require enabling the bridge flag.

This is **Pi session persistence, not a crash-atomic filesystem journal**. There
is no separate fsync protocol, power-loss guarantee, automatic rollback recovery,
or resubmission. Session recording may itself fail. The native patch tool's
mutation and feedback behavior is unchanged; optional preview capture is enabled
only by the bridge adapter.

### Presentation bounds

- UTF-8 snapshots: 512 KiB per file, 2 MiB total per before/after pass.
- Diff payloads: 96 KiB per operation; expensive diffs are omitted after a
  100 ms per-diff / 500 ms overall elapsed computation budget (not an I/O deadline).
- Serialized feedback: at most 32 KiB per operation.
- Serialized receipt: at most 192 KiB, with 1 MiB supplementary diff/feedback
  evidence per Bash invocation. Additional previews are omitted explicitly.
- Terminal controls in saved paths, diff content, and diagnostic text are
  visualized rather than executed.

```fish
npm --prefix rich-tools run test:patch-rendering
```

The installed-Pi integration exercises production registration, CLI/socket work,
formatting, error-path receipts, and actual renderer functions. It restores three
session variants in fresh Pi processes with the bridge disabled: a complete
session, terminal records without final Bash results, and an interrupted
started-only prefix. Target files are changed before restoration to verify that
the saved previews remain historical evidence. No model credentials or paid
requests are involved.

Unit tests cover net changes, formatter failure, aliases, missing previews,
recording failures, deduplication, branch/compaction projection, concurrent
progress, coalescing, terminal controls, and widths from 1 to 140 columns.
Stage 6 adds real reload coverage. Neither stage claims machine-crash recovery
or confinement against hostile filesystem writers.

## Stage 4: local executable

Start a new Pi process with the extension loaded:

```fish
pi
```

The bridge grants **trusted local Bash descendants the Pi process's
managed patch authority** by default. Requests still require an active
native `apply_patch` tool and a trusted project. Disable it with
`pi --no-patch-bridge`. The older `--patch-bridge` flag remains accepted but is
unnecessary; the opt-out wins if both flags are supplied. Universal third-party native
`tool_call`/`tool_result` hooks are not dispatched; bridge calls share our patch
engine and `code-feedback` participant, not arbitrary extension policy hooks.
Disable the bridge if protection depends on such hooks.

`bin/apply_patch.mjs` is a thin Node client. The extension lazily creates a private
temporary directory containing its Unix socket, a client launcher, and a small
compiled Linux peer probe. Only managed local Bash invocations receive the
launcher directory and capability in their environment. Neither Pi's global
environment nor workers' launch configuration is changed. Inherited bridge
credentials and their PATH entry are stripped from this Bash wrapper before a
new invocation's environment is composed.

Agent shell commands may use either form:

```fish
apply_patch < /tmp/change.patch
python generate_patch.py | apply_patch
```

Python `subprocess.run(["apply_patch"], input=patch, text=True, check=True)` also
works, including a subprocess-specific cwd. If the generator must succeed before
any patch is applied, first write a file and then use `and`:

```fish
python generate_patch.py > /tmp/change.patch; and apply_patch < /tmp/change.patch
```

The executable is not installed on the user's global PATH. User-entered `!`
commands do not receive the bridge. There is no standalone write fallback, shell
interception, generic tool-dispatch endpoint, or automatic resubmission.

### Authority boundary

Admission uses a random per-invocation bearer capability, Linux `SO_PEERCRED`,
peer process start-time checks, `/proc` cwd, and the context observations tested
in stage 1. Missing observations and detected mismatches fail closed. Production
builds the local `peer.c` with `/usr/bin/cc` and uses embedded Bun's guarded
`net.Socket._handle.fd` interface. The launcher uses `/usr/bin/node`, never
Pi's `process.execPath`. Missing compiler/runtime support fails the bridge-enabled
invocation; no packages or privileges are installed.

These checks catch ordinary accidental context crossing. They **do not prove
sandbox equivalence or isolate hostile same-user code**. Possession/delegation of
the capability intentionally conveys the originating invocation's authority.
Do not forward `PI_PATCH_BRIDGE_*` into workers, remote processes, containers,
or sandboxes. Socket delegation and changes after `/proc` observations remain
outside this trusted-local contract. General sandboxed execution is not supported.

### Lifetime and results

Each parent has independent admission state, abort signal, request IDs, pending
callbacks, and receipts. Socket work dispatches directly while Bash is running;
it does not wait for Pi to become idle. Queued operations recheck authority
inside the file queues before snapshots and again before application.

Bash timeout and Pi abort explicitly revoke admission and cancel child work.
Normal shell exit also revokes admission; accepted work must settle before the
Bash result finalizes. Formatting remains inside the coordinated mutation window.
A client disconnect does not discard its accepted operation or receipt.
Reload/shutdown revokes and drains the old server before removing its endpoint.

Exit status is **0 only for an applied mutation**, **1 for other mutation
outcomes**, and **2 for usage/transport/admission failures**. Formatting and
diagnostic failures remain independent; even strict diagnostic feedback does not
rewrite an applied mutation into a CLI mutation failure. Their warnings appear
in CLI text and their statuses in receipts. A lost response can follow a committed
edit: inspect Pi's result/files rather than retrying blindly.

The protocol deduplicates a request ID within its active invocation, requiring
the same patch digest and cwd; it does not reapply an accepted request. The CLI
itself never retries. Outcome lookup after parent completion or a crash is not
implemented.

Final Bash results retain bounded `details.piPatchBridge.receipts` and a text
summary even after errors, cancellation, or stdout redirection. Those details
participate in Pi's ordinary tool-result session storage. Stage 5 adds the
independent records and bounded child rendering described above; crash recovery
remains out of scope. The native tool's error conventions remain unchanged.

### Bounds

- 256 KiB UTF-8 patch; 2 MiB encoded request frame.
- 128 operations; initial target sizes at most 2 MiB each and 8 MiB in total.
- 32 requests / 2 MiB submitted patch bytes per invocation.
- 16 active invocations; 4 pending requests per invocation / 8 globally.
- 32 connections; absolute 5-second frame-admission deadline.
- 60-second operation cancellation deadline; 90-second client reply timeout.
- 16 KiB CLI text; bounded, explicitly abbreviated mutation receipt text.

Deadlines request cancellation, then drain mutation/formatter work. They are not
a promise to interrupt an uninterruptible kernel operation. Initial target-size
observations do not guard hostile filesystem races or bound arbitrary trusted
formatter output. Existing external-write and crash-atomicity limitations apply
equally to the native and CLI adapters.

```fish
npm --prefix rich-tools run test:patch-bridge
```

This runs transport/operation tests and an offline installed-Pi integration with
the production Bash wrapper, peer probe, CLI, and feedback participant. Coverage
includes arguments/stdin, Python cwd, concurrent parents, partial mutation,
invalid/revoked capabilities, restricted clients, inherited credential stripping,
formatter settlement, timeout/abort/parent exit, and error-path receipt merging.
Validation on Pi 0.85.1 / Bun 1.3.14 also passes both package typechecks, the
package unit suites, the stage-1 probe, and the native-operation/feedback
integrations.
`env BRIDGE_KEEP=1 npm --prefix rich-tools run test:patch-bridge` retains isolated
integration evidence. No paid model calls or user-workspace mutations are used.

## Stage 3: managed patch feedback

`src/patch-feedback.ts` defines a small participant contract. The native adapter
discovers `code-feedback` through Pi's session-local event bus and injects it into
`executePatchOperation()`. No process-global participant registry, synthetic tool
events, socket, or CLI is involved.

The coordinated window now contains before-state capture, patch application,
formatter settlement, and final-state capture. Diagnostics run after releasing
the file queues, using captured content with mutation-generation and content-hash
checks. They share one inline budget across the patch; only read-only diagnostic
refreshes may continue in the background.

Successful sections are collapsed into net file identities for feedback:
repeated updates format once, move chains refer to their original before state
and final destination, and create/delete pairs need no final formatter. Raw patch
operation results and existing application semantics are unchanged.

`PatchOperationResult.feedback` reports formatting and diagnostics independently
of `mutation`. Disabled, untrusted, or absent feedback is explicit. Formatter and
diagnostic failures cannot turn a known applied mutation into an unknown/rejected
one. Strict linked diagnostics still mark the native tool as an error while its
structured mutation outcome stays applied. Native result details retain the
existing `piCodeFeedback` payload without duplicating it under `feedback`.

Production native patch hooks no longer take early snapshots or perform a second
format pass. Hook-only embedders without the discovery bus retain their existing
adapter behavior. This is shared integration with our feedback service, not
universal third-party tool-hook dispatch.

The formatter supervisor drains Linux process groups on timeout, cancellation,
and wrapper exit before returning. It does not sandbox hostile formatters that
deliberately detach into a new group, and cancellation may wait on uninterruptible
kernel work. Existing write/edit/LSP coordination, external filesystem races,
and crash durability guarantees are not expanded by this stage.

Validation covers queue admission and formatter exclusion, move chains and parent
aliases, partial/rolled-back edits, formatter writes before failure, cancellation,
stale diagnostics, and unavailable feedback. An offline installed-Pi integration
runs the production native tool and feedback extension in both registration
orders with a real deterministic formatter subprocess.
The installed-Pi test also cancels a TERM-ignoring formatter and verifies its
process is gone before the applied mutation and failed-formatting result settle.

Validation on Pi 0.85.1 / Bun 1.3.14 includes both package typechecks, the full
package suites, the stage-1 probe, and the native-operation/feedback integrations.
The existing `workspace diagnostics report per-file timeouts explicitly` test
was intermittent during validation (`ready` versus `stopped`); the same failure
was reproduced from an untouched `HEAD` archive. Its behavior was not changed.

```fish
npm --prefix rich-tools run test:patch-feedback
npm --prefix code-feedback test
npm --prefix rich-tools test
npm --prefix code-feedback run typecheck
npm --prefix rich-tools run typecheck
```

## Stage 2: shared mutation operation

`src/patch-operation.ts` now owns argument preparation, patch-envelope parsing,
mutation queue admission, application, and structured mutation outcomes.
`src/tool.ts` is the native-tool adapter; `src/patch-tool-result.ts` handles its
text and details representation. The service has no tool envelope, UI, session,
socket dependency; feedback is now injected through the stage-3 participant.

The native parser, repairs, fuzzy matching, file application rules, and
partial-success behavior remain in use. The result explicitly distinguishes
`applied`, `rejected`, `partial`, `rolled-back`, and `unknown`. Incomplete rollback
is `unknown`, not evidence that no changes remain. Native failures are
`isError` results (Pi ≥ 0.99) that carry the structured mutation details
directly. (Until then they threw `DiffError`, and a `tool_result` hook restored
the details that Pi dropped with the exception.)

Queue keys are resolved before deduplication and ordering, preventing
non-reentrant alias locks and inverted multi-file acquisition. Missing paths
resolve their nearest existing ancestor so patch requests through parent aliases
coordinate. The Node fallback queue also releases correctly on thrown errors.

Cancellation is checked before preparation, during queue admission/preflight, and
around commit operations. A cancelled queued request may return before its
abandoned queue registration drains; its guarded callback cannot mutate later.
Once the mutation window is entered, cancellation waits for application/rollback
to settle. Progress observers cannot discard an operation result by throwing.

Stage 2 originally returned only mutation results. Stage 3 adds explicit
formatting/diagnostic outcomes; it still does not add receipt persistence.

Stage-2 tests cover preparation, repairs, line endings/BOM, fuzzy matching,
dependent operations/moves, partial failure, rollback and incomplete rollback,
cancellation, alias ordering, abandoned queues, and native error-detail merging.
An additional offline test exercises actual Pi file queues and native tool
dispatch with writes restricted to its temporary test cwd.

```fish
npm --prefix rich-tools run test:patch-operation
npm --prefix rich-tools test
npm --prefix rich-tools run typecheck
```

Limits remain explicit:

- Queue identities are snapshots; this does not prevent external filesystem
  races, symlink swaps, or writes from other processes. (Since `apply_edit`,
  in-place updates detect a write between read and commit; see the top section.)
- Pi's built-in queue falls back to a lexical key for missing files. The
  canonical missing-path coordination added here covers patch requests; it
  cannot guarantee coordination with every missing-file alias used by another
  tool.
- Paths used for application and virtual preflight retain existing semantics;
  canonical lock identity is not a new filesystem-identity transaction model.
- Stage 2 introduced no crash recovery, durable mutation journal, new policy
  gate, executable, or live socket service. Stage 4 adds the bridge above,
  not stronger filesystem transactions.

## Stage 1: isolated runtime probe

The probe uses the installed `/usr/bin/pi`, not a dependency copy or a mocked
dispatcher. Verified on Pi **0.85.1**, embedded Bun **1.3.14**, Node **22.23.2**,
on the local Linux host.

### Scope

This stage adds:

- `src/patch-operation-contract.ts`: the proposed operation/receipt types and
  mutation-to-exit-status mapping, independent of Pi's tool-result envelope.
- `scripts/patch-bridge-spike.integration.mjs`: an explicitly invoked integration
  test.
- `scripts/fixtures/patch-bridge-spike/`: a test-only extension, Node client, and
  small Linux peer-credential probe.

Neither the native patch tool nor the live Bash wrapper imports the probe fixtures.
The fixture **rejects every patch without executing it**. It exercises real
shell execution, Unix sockets, tool events, cancellation, and persistence, not
patching or formatting.

## Run

From the extensions directory:

```fish
npm --prefix rich-tools run test:patch-bridge-spike
npm --prefix rich-tools run typecheck
```

Requirements: the installed standalone Pi, Node, and a C compiler (`cc`).
The test builds a temporary shared library and a negative-test launcher; it
does not install anything or require elevated privileges.

Each run uses a private temporary directory, isolated HOME/config/session
files, an allowlisted environment, disabled resource discovery and telemetry,
and a deterministic in-process provider. No model credentials or paid calls
are involved. Temporary files are removed after the test.

To retain evidence for debugging:

```fish
env SPIKE_KEEP=1 npm --prefix rich-tools run test:patch-bridge-spike
```

The test prints the retained directory. It contains scenario reports and Pi
session JSONL files. These are test artifacts, not a production receipt store.

## Verified integration points

| Probe | Observation / implementation consequence |
|---|---|
| Two concurrent Bash calls | Both clients reach a rendezvous in Pi while both parent calls are active. Socket work need not wait for the parent tool to finish. |
| Parent attribution | Capabilities map requests to explicit invocation records. Each receipt retains the correct Bash call ID. |
| Client identity and cwd | `SO_PEERCRED` supplies PID/UID/GID; `/proc/<peer>/cwd` supplies cwd. Deliberately false client PID/cwd fields do not control either. A client launched after `cd nested` is resolved correctly. |
| Restricted client | A launcher adds `PR_SET_NO_NEW_PRIVS` before executing the client. The server rejects the context mismatch. |
| Invalid/expired capability | An invalid token and requests after parent finalization are rejected while the server is still alive. |
| Progress | Child progress travels through the originating tool's update callback and appears in Pi's JSON event stream. Production will need to merge these updates with shell output. |
| Bash exit 17 | Pi marks the tool as an error. A `tool_result` handler still attaches the child receipt while preserving another handler's details and the shell error text. |
| Built-in Bash timeout | The shell terminates, but neither the incoming signal nor the private operation signal is automatically aborted. The wrapper must cancel/drain child work. |
| Explicit shared deadline | A wrapper-owned controller aborts shell and child work. The error result retains the settled receipt. |
| Pi abort | Calling `ctx.abort()` exercises the actual agent abort path. The incoming signal aborts; child work settles before the result hook; the error receipt survives. |
| Persistence and restore | Start/settled records appended during execution survive in Pi's session branch. A second Pi process restores the same receipts and renders a plain child-operation summary without live state. |

The runner asserts these observations. It also asserts that the proposed target
file does not exist in either tested cwd.

The probe returns transport success for a deliberately rejected patch so it can
test shell exit behavior separately. The production CLI must use the mutation
exit mapping: `applied` is zero; rejected, partial, rolled-back, and unknown
outcomes are nonzero.

## Operation contract

An identity contains:

- operation ID and session generation;
- native-tool or Bash origin, with the real tool call ID;
- absolute execution cwd;
- SHA-256 of submitted UTF-8 patch bytes, before parser repairs.

A terminal receipt adds:

- start and settlement timestamps;
- mutation outcome and per-operation results;
- formatting outcome;
- diagnostic outcome;
- optional interruption cause and warnings.

Mutation, formatting, diagnostics, and interruption are separate facts. In
particular, cancellation does not imply rollback, and a diagnostics failure
does not imply patch failure. A terminal receipt cannot represent pending
formatting; only non-mutating diagnostics may remain pending.

Persistence distinguishes a `started` record from a `settled` receipt. A start
without a terminal receipt is incomplete evidence, not proof that no files
changed. This stage does not implement crash recovery or automatic retry.

## Caller-context boundary: evidence, not sandbox attestation

Embedded Bun exposes a usable socket descriptor through `net.Socket._handle.fd`;
the small FFI helper can query Linux `SO_PEERCRED`. This is **a private runtime
interface**, not a promised Pi/Node API. A production adapter must fail closed
if it is unavailable, and this integration test must guard runtime upgrades.

The fixture compares peer credentials, supplementary groups, effective
capabilities, `NoNewPrivs`, seccomp status/filter count, user/mount/PID namespaces,
and filesystem root identity with Pi's context. Missing observations or
mismatches reject the request.

This demonstrates kernel-backed admission checks for ordinary local clients.
It does **not** establish full sandbox equivalence:

- `SO_PEERCRED` identifies the connection opener; passing the connected socket
  to another process does not change those credentials.
- `/proc` observations are snapshots, not an atomic custody mechanism. Process
  exit/reuse or context changes require further handling.
- Namespace equality and seccomp filter counts do not establish equality of
  all filesystem/security policies.
- Same-user processes and deliberate capability delegation are not isolated by
  a private socket directory or bearer token.

Do not expose this fixture as a file-writing service. Stage 4 chose the explicitly
trusted local invocation capability contract, initially with opt-in activation.
The production bridge now defaults on, without changing those authority checks. These probes
must not be advertised as a general sandbox-preserving RPC boundary.

## Decision

Stages 2–3 have extracted the shared operation and integrated patch feedback.
The installed Pi runtime supports the necessary dispatch, error-hook, progress,
and persistence integration points.

Stage 4 retains explicit invocation admission/cancellation/draining and merges
receipts on error paths under its trusted-local authority contract. Universal third-party
tool-hook compatibility still requires a Pi dispatch API; this integration does
not manufacture native child tool calls.

Stage 5 adds independently persisted operation records and child diff rendering.
Validation on Pi 0.85.1 / Bun 1.3.14 passed 316 rich-tools unit tests, 247
code-feedback tests, both typechecks, and 37 targeted rendering/bridge tests
including the fresh-process restoration scenarios.

Not tested by the stage-1 probe: real patch commits/rollback, formatter process settlement,
production diff rendering, compaction/fork UI behavior, live `/reload`,
crash durability, worker isolation, or hostile concurrent filesystem changes.
