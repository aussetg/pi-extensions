# Changelog

What was connected when, and how it was validated. Newest first. The lab
documents in `tests/lab/` hold the detailed validation evidence; the README
describes the system as it is.

## Unreleased

### Inactive until sealed

- The bootstrap checks that the current build is an installed release. If not, it
  registers only the history renderers: no tools, prompt lines, commands or inbox
  polling.

### Dependencies

- Runtime: `acorn` 8.19.0, `amaro` 1.3.0 (type stripping now from SWC 1.16),
  `ignore` 7.0.17. TypeScript stays on 6.0.3: the build uses the compiler API,
  which TypeScript 7.0 does not ship.
- Development: Vitest 5.1.2 (with Vite 8 as its peer), esbuild 0.28.2, and
  `@types/node` 22, matching `/usr/bin/node`.
- Dependency install scripts are denied in `allowScripts`; esbuild runs from
  its platform package.
- Validated: `npm run check` suites and `tests/lab/shared-auth.lab.ts`.

### SDK 1.11.0

- Workers bundle Pi 1.11.0. Only the capsule Pi version changes: the built-in
  tool schema hashes and the extension-loader line the build patches are the same.
- Validated on this host: `npm run check` suites and
  `tests/lab/shared-auth.lab.ts` against the standalone Pi 1.11.0. Not validated
  on 1.11.0: the kernel-lab suites and any live provider. The release is rebuilt
  but not sealed.

### SDK 1.8.0

- Workers bundle Pi 1.8.0. The capsule Pi version and the `find` and `grep`
  schema hashes follow it (Pi 1.6 made their path patterns relative to the
  search directory); the extension-loader line the build patches is unchanged.
- The receipt renderer trims a copy of Markdown output: Pi 1.6 returns cached,
  read-only render arrays.
- Validated on this host: `npm run check` and `tests/lab/shared-auth.lab.ts`
  against the standalone Pi 1.8.0. Not yet validated on 1.8.0: the kernel-lab
  suites (`host-inference.lab.ts`, `private-launcher.lab.ts`) and any live
  provider. The installed release is rebuilt but not sealed.

### Prompt caching for agent inference

- Host inference no longer sends `cacheRetention: "none"`. It uses short
  retention and one cache key per agent lane, so providers cache an agent's
  growing context instead of billing every turn at full input price.
- The owner's frame prefix gains the root-issued lane. The host derives the
  cache key from the run and that lane; a worker request cannot carry one, and
  a request without a key is refused before authentication.
- Unit tests cover the frame, the key and the provider request body. Not yet
  run in the lab, and the installed release is not rebuilt.

### Credential-safe inference diagnostics

- Host failures retain stage/reason codes, request ordinal, observed HTTP status
  and allowlisted network/provider codes in the journal and worker reply. SDK
  failures preserve them in the run summary instead of replacing them with a
  generic credential-free inference error.
- Diagnostics contain no raw exceptions, credentials, headers or provider
  payloads. Tests cover redaction, forged records, HTTP and stream errors,
  timeouts, journal exhaustion, native relay and SDK summary propagation.

### Unit-test discovery

- Vitest discovers TypeScript and JavaScript module tests only under `tests/`.
  The live workflow fixture's `node:test` files stay with their own runner and
  no longer fail the unit suite with “No test suite found”.

### Catalog reads and cache retention

- History scans fill the bounded 512-entry cache without evicting cached runs.
  Larger histories retain their cached working set across scans, and a focused
  lookup stays cached even after a full scan.
- Exact IDs read only the selected run. Prefix matching and short-ID generation
  enumerate directory names without opening unrelated databases or probing
  their private execution status. Fingerprint invalidation and root/symlink
  checks remain in place.

### Protected-only settlement recovery

- Review creation and recovery share the selection-refusal rule. A passing
  verifier no longer makes a protected-only rejection look corrupt during
  reconciliation; its original verification result and refusal remain distinct.
- Recovery tests interrupt before rejection, after rejection and after
  retirement, check delivery of the selection-refused reason, and reject
  inconsistent review outcomes or refusal claims even when rehashed.

### Admission-bound Git ignore policy

- Admission now retains rules and tracked-path exceptions, rather than only
  names that already existed. New ignored files and directories stay out of
  optimization measurements, proposal selection, verification comparisons and
  recovery.
- Ignore discovery reads names before native content hashing, skips excluded
  subtrees and preserves tracked files. Worker and later host rule edits do
  not change the admitted policy. Tests compare nested, escaped, negated,
  global and local rules with Git and cover oversized new ignored output.

### Live-apply preimage retention

- Successful application no longer unlinks displaced baseline objects. A
  matching hash or inode observation cannot rule out later editor writes.
- Replacement and deletion regressions keep an editor descriptor open across
  complete private application and replay, then verify that late writes remain
  reachable under the retained sibling name.

### SDK output scratch

- Native SDK profiles set `TMPDIR=/state` before Node starts. Large Bash output
  now spills into the worker's existing private, quota-accounted scratch instead
  of crashing on a missing `/tmp`.
- SDK and private lifecycle regressions exceed both output truncation limits,
  reopen the complete mode-0600 logs, and finish the read-only task.

### Sealed host OAuth

- The credential-holding host entry registers the SDK's static OAuth loaders.
  Its default dynamic OAuth paths are deliberately opaque to bundlers and
  cannot resolve beside an installed standalone entry.
- Build closure now requires the static registry and concrete OAuth modules.
  Native lab coverage includes synthetic Codex subscription authentication,
  alongside API-key authentication, against the sealed release.

### Installed capsule mount target

- The build now inventories a file inside the fixed capsule mount target.
  The installer's file-only projection therefore preserves that directory;
  previously whole-directory lab copies hid its absence after real installation.
- Release verification refuses an uninventoried capsule mount target before
  starting an owner. Regression checks exercise the actual compiled release
  through approved file-only staging.

### Private project-root permissions

- Native launch distinguishes project snapshots from private storage. Project
  roots retain ordinary imported permission bits such as `0755`; execution,
  state, inputs and capsules still require `0700`. Ownership, held-inode
  identity and immutable incoming-snapshot checks are unchanged.
- The native custody check reports which directory kind was refused. Lab
  launch fixtures now default to `0755` instead of hiding the failure behind
  private project permissions.

### Workspace startup and stop

- Clean import commits the whole private Btrfs tree before sealing instead of
  syncing every dependency file and directory separately. Hash, ownership,
  source-change and frozen-tree checks are unchanged.
- Stop reaches workspace preparation. Native helpers are signalled and their
  actual exit is awaited before custody is released. A confirmed setup stop
  publishes `stopped` without starting agents; partial objects remain retained.
- A console hidden behind a confirmed stop can be reopened immediately.
  The previous action cannot later reopen or replace the new console.
  Active private runs say “Running privately”; unavailable live counts no
  longer appear as zero admissions.

### Optional private storage quotas

- Private agent execution now follows the existing storage policy: use
  traditional qgroups when enabled; otherwise run without per-run disk limits.
  Clean imports keep storage-UID ownership and access checks in both modes.
  Workspaces, scratch, checkpoint derivatives and recovery pin the mode observed
  at admission. Permission errors, I/O failures and changed accounting still refuse.
- Native quota failures now retain their error response instead of surfacing
  as a misleading JSON parse failure.

### Shared research credentials and completion display

- Host research reads the interactive search tool's existing `kagi.json`.
  Credentials stay in the host process; no workflow-specific copy is needed.
  Malformed JSON refuses without echoing credential contents.
- Completion cards print a failure reason once, even when attention repeats
  it. Distinct attention remains visible, and restored messages are handled too.

### Live-session startup

- Model admission validates only routed models, so unsupported metadata on an
  unrelated catalog entry cannot block a workflow or schedule. The capsule's
  closed scalar allowlist now includes the current Pi SDK compatibility flags;
  arbitrary payloads and routing objects still refuse.
- Draft review and launch preparation use static SDK-dependent imports.
  Native lazy ESM imports could bypass standalone Pi's virtual modules.
- The control worker uses explicit `/usr/bin/node` and JSON IPC. It no longer
  inherits the standalone Pi executable or incompatible advanced serialization.
- Production smoke now exercises the actual extension in standalone Pi with
  an isolated home and dummy model metadata. It checks catalog registration,
  draft validation and compare-and-swap replacement, and launch preparation.
  No provider request or privileged workflow run is made.

### Operability

- `/flow reconcile RUN` (privileged `reconcile-v1`) concludes a private run
  whose owner is gone. It delivers a committed result, finishes a
  bundle-backed settlement, or fails an interrupted execution with
  `interrupted-private-execution` after sealing scratch. A failed or killed
  owner no longer publishes a `waiting` terminal, so the conclusion is the
  run's one immutable outcome. `/flow open` offers Reconcile for such runs.
- Stop is bounded: the private unit now has a one-minute stop timeout with
  SIGKILL. With a task stuck in the kernel, `systemctl stop` returns after
  three timeouts and the unit fails. A worker group still populated 30 seconds
  after its first kill publishes `wedged.json`; runs show `private-run-wedged`
  with pid, state and wait channel.
- A conflicted live application lists the paths it already changed, the
  conflicting or unapplied ones, and every retained `.pi-live-apply-*`
  sibling. `application.json` records `changed` and `retained`.
- `/flow delete`, `delete-v1` and every deletion stub are gone. There is no
  run deletion.
- `HostInferenceChannel.request` takes no per-call signal: cancellation is
  channel-wide and belongs to the launcher's run signal.
- The installer stops only boundary units that systemd has loaded, so it
  installs on a host without them (a first install, or after
  `reset-workflow-state.mjs`).

Validated: typecheck, flows typecheck, build, source audit, production smoke
and the unit suite. Kernel lab (systemd 261): a transient unit with the
production kill properties and a task blocked on a suspended device-mapper
target stops in three timeouts (15.6 s at 5 s) with `Result=timeout`, the
owner's flock is free, the same unit name cannot start again until the task
exits, and systemd then removes the cgroup tree. Not run: an installed
release, a real private run, `reconcile-v1` end to end.

### Code shape

- Private record format tags no longer carry a `-vN` suffix. The release
  already versions them: every record binds the run's admission hash, the
  admission binds the intake, and the intake must name the running release,
  so another release refuses the run before it reads any record. Nothing is
  migrated.
- Final settlement is three modules: `private-final-plan.ts` (inventory and
  selection), `private-final-candidate.ts` (construct and verify F) and
  `private-final-settle.ts` (accept, apply, retire). The sandboxed publisher
  stays separate in `private-final-publisher.ts`.
- Control requests to the scope owner have one typed schema,
  `private-scoped-protocol.ts`, checked once at the mailbox boundary.
- No function in `src/runtime/private-*.ts` exceeds 150 lines; the source
  audit enforces it.
- `workflow-private-quota` no longer compiles the socket broker: the quota
  parser lives in `native/workflow-btrfs-quota.h`, shared by both programs.

### SDK 1.3.0

Validated against Pi 1.3.0 on this host: `npm run check` and
`tests/lab/shared-auth.lab.ts` (standalone Pi and the bundled SDK serialize
`auth.json` transactions; synthetic credentials). Not yet validated on 1.3.0:
the kernel-lab host-inference suite (`tests/lab/host-inference.lab.ts`) and
any live provider.

### Private lifecycle status

The notes below were the README's status summary while the private path was
being connected.

**Current execution boundary:** agent workflows require the root-private
lifecycle. The prepared coordinator refuses them; its former SDK launcher,
automatic restart supervisor, and worker credential channel have been removed.
The private read/write-agent path connects per-role model capsules, SDK tools,
host-held inference/research, independently held scope workspaces, concurrent
SDK workers, capture and scope-local finalization. Its bounded result publication
feeds the normal caller, notifications and console without exposing execution
SQLite or changing the original queued admission database. Interrupted runs
require reconciliation rather than automatic relaunch.
Writer runs now connect held-owner verification, acceptance, conflict-checked
live application and immutable retirement. Only a completely applied and
retired run reports success; failures retain evidence and require reconciliation.
Writer worklists and nested `map`/`parallel` forks are connected.
Joins resume the unchanged parent: they never merge branch files.
Receiving agents get both first-class committed handoffs and clearly advertised
read-only mounts of full predecessor and terminal-branch filesystems.
Reviewed commands now run in separate native workers. Read-only commands use
immutable snapshots; temporary commands use disposable derivatives and never
change parent W. Committed command/measurement results and exact artifacts
are indexed and mounted for causally downstream agents.
Optimization uses fresh evaluator samples, a separate parser and root-held
baseline/best captures. Rejection restores an exact derivative of the held best
tree, including deletions; it does not authorize proposal acceptance.
The final summarizer is read-only. Before candidate construction, final capture
must still equal the accepted measured best, including topology and the caller's
write-path boundary. Later mutations require another accepted measurement.
The private parser reads complete bounded sample files; the older inline-command
adapter refuses output that exceeds its preview.
See [private commands and optimization](tests/lab/PRIVATE-COMMANDS-OPTIMIZATION.md),
[private concurrent scopes](tests/lab/PRIVATE-CONCURRENT-SCOPES.md) and the earlier
[serial structured-control milestone](tests/lab/PRIVATE-STRUCTURED-CONTROL.md),
[private writable agents](tests/lab/PRIVATE-WRITERS.md),
[private agent tools](tests/lab/PRIVATE-AGENT-TOOLS.md) and
[private results](tests/lab/PRIVATE-RESULT.md) for validation and limits.
Production host admission and live-provider validation remain unestablished.
Private candidate or experiment receipts alone cannot authorize settlement,
application or retirement. The final owner continuation holds that authority.
Final-root capture, complete inventory, fixed selection and clean C/F
construction are connected; F is checked against the entire selected tree.
The private final owner compares both complete immutable trees, so directory
renames carry every descendant. Git-ignored paths are never compared or applied;
`node_modules` is still copied into the baseline for verification. See
[baseline import](WORKSPACE.md#baseline-import-and-ignored-paths).
Git protection applies to every exact `.git` path component. A protected-only
delta is rejected; it is not an empty successful application.
See [private final candidates](tests/lab/PRIVATE-FINAL-CANDIDATE.md).
See [private settlement](tests/lab/PRIVATE-SETTLEMENT.md) for the connected
settlement path and its validation limits.
