# Workflows for Pi

`workflows` is a Pi extension for running reviewed TypeScript workflows as
durable, named jobs on one Linux workstation. Workflow source uses ordinary
TypeScript control flow. The runtime owns effects, persistence, structured
concurrency, proposal authority, replay, scheduling, and human control.

This is intentionally not a portable or multi-tenant workflow engine. It is
built for one systemd/Btrfs Linux host and has no fallback execution paths.

## Execution boundary

Agent workflows run only through the root-private lifecycle; the prepared
coordinator refuses them. One root owner per run holds the project workspace
and issues every SDK, control, command and verifier process into its own
cgroup and namespace. Inference and research go through a separate host
process that holds the provider credentials; workers never see them. Results
reach the caller, notifications and console as a bounded publication, never
as execution SQLite. An interrupted run waits for `/flow reconcile`; nothing
relaunches it automatically.

- **Scopes.** Each agent works in a held Btrfs workspace. `map` and
  `parallel` forks get their own; a join resumes the unchanged parent and
  never merges branch files. Downstream agents receive committed handoffs and
  read-only mounts of predecessor and terminal-branch filesystems.
- **Commands.** Reviewed commands run in separate native workers: read-only
  commands on immutable snapshots, temporary commands on disposable
  derivatives that never change the workspace. Their results and artifacts
  are mounted for causally downstream agents.
- **Optimization.** Each measurement takes fresh evaluator samples, parsed
  by a separate process, against root-held baseline and best captures.
  Rejection restores an exact derivative of the best tree. The final proposal
  must still equal the accepted measured best.
- **Settlement (writer runs).** The owner compares the complete held trees
  (baseline Q, proposal P), selects every unprotected change, builds a clean
  candidate F, runs the admitted verification commands against F, then
  accepts, applies to the live project with per-path conflict checks, and
  retires. Only a fully applied and retired run reports success. Git-ignored
  paths, including newly created names, are never compared or applied.
  Ignore rules and tracked-path exceptions are pinned at admission; a
  protected-only delta is rejected.
  A conflict stops application without rollback: the run waits with
  `private-proposal-live-conflict` and lists the paths already changed, the
  conflicting or unapplied ones, and each displaced original kept beside its
  path as `.pi-live-apply-*.stage` or `.retired`. Displaced originals also
  remain after a clean application, even if they still match the baseline:
  an editor may write through an open descriptor later. The application
  record lists retained paths; automatic cleanup never unlinks them.
  See [baseline import](WORKSPACE.md#baseline-import-and-ignored-paths).

Limits: production host admission is off (`productionAdmission: false`), so
execution runs only in the reviewed guest and disposable-host validation
modes, and no live provider has been validated. [CHANGELOG.md](CHANGELOG.md)
records when each part was connected; `tests/lab/PRIVATE-*.md` hold its lab
validation.

### Who selects what?

There is **no intermediate evidence curator or separate proposal receiver
agent**. The actual downstream worker gets indexed handoffs and full read-only
causal filesystem evidence, including unpublished files, and chooses what to
use. Sequential workers continue the same workspace. Branch joins instead
resume the unchanged parent; a downstream writer explicitly incorporates any
chosen branch work.

Final settlement is a different boundary: it concerns only changes left in the
**final root workspace**, not the incoming evidence mounts. The host
selects every non-protected root change, constructs a clean candidate, and runs
admitted tests and diagnostics in fresh, isolated F derivatives. Verification
profiles are command-only: they do not promise secret screening, extra diff
restrictions, or an independent reviewer. Unsupported `diffInspection`,
`adversarialReview`, and `scratchPaths` fields are refused, not ignored.
Acceptance and live conflict-checked application are connected in the private
laboratory path. See
[evidence handoff versus settlement](ORCHESTRATION.md#evidence-handoff-is-not-final-settlement)
for the contract and an example.

## Documentation

- [WORKSPACE.md](WORKSPACE.md) describes snapshot authority, Q/W/P/C/F
  proposal objects, project views, publication, live apply, evidence, and
  cleanup.
- [ORCHESTRATION.md](ORCHESTRATION.md) describes process identities, durable
  execution, systemd ownership, privileged brokers, schedules, releases, and
  measured startup behavior.
- [SECURITY.md](SECURITY.md) is the normative threat model and security
  contract. Read it before allowing a workflow to modify a project.
- [CHANGELOG.md](CHANGELOG.md) records what changed and how it was validated.

## What the extension adds

| Surface | Purpose |
| --- | --- |
| `workflow` tool | Runs only installed definitions exposed by namespace policy. Its schema is generated from the exact definitions available when the Pi session starts. |
| `workflow_draft` tool | Creates, compare-and-swap replaces, and validates inert `.flow.ts` drafts. It cannot install, expose, promote, approve, or execute them. |
| `/flow` | Lists and explains definitions; launches, inspects, controls, reconciles, and replays runs; reviews and promotes drafts. There is no run deletion. |
| `/schedule` | Creates, reviews, inspects, and controls durable systemd-backed schedules. It is human/RPC authority and is not a model tool. |
| `/goal OBJECTIVE` | Awaited alias for `/flow run builtin:goal`. |
| `/execute-plan OBJECTIVE` | Awaited alias for `/flow run builtin:execute-plan`. |

Five bundled definitions are model-exposed: `execute-plan`, `goal`, `optimize`,
`package-audit`, and `research`.

## Requirements

The runtime fails closed unless the required host facilities are available:

- Linux with cgroup v2 and systemd;
- a working systemd user manager;
- Btrfs for projects and workflow storage;
- Node.js 22 or newer at `/usr/bin/node`;
- `/usr/bin/systemd-run`, `/usr/bin/systemctl`, `/usr/bin/systemd-analyze`,
  and `/usr/bin/setpriv` for ordinary effects and schedule operation;
- Pi `1.11.0` and `typebox` `1.3.27`, matching `package.json` (see
  [SDK version](#sdk-version));
- enough local space for snapshots, proposal evidence, sessions, and
  artifacts.

All execution requires the reviewed root-side installation, storage UID/GID
1000, the fixed physical broker, and fs-verity. Private (agent) execution
additionally requires worker UID/GID 2000 and idmapped-mount support: private
SDK, control and command workers run as UID/GID 2000 over idmapped views. The checked-in policy has `productionAdmission: false`;
execution is available only in the reviewed guest or disposable-host
validation modes.

Every run is bound to the release storage policy. The runtime never enables
Btrfs quotas. When traditional qgroups are already enabled on a participating
filesystem, the privileged physical broker creates a deterministic level-1
qgroup with a 4 GiB exclusive limit, and every run snapshot inherits it.
Ordinary and private execution support quota-disabled filesystems without a
per-run space limit. With quotas enabled, private execution, state, outputs
and notes share a run-accounted scratch subvolume with a separate 256 MiB
referenced-byte ceiling. With quotas disabled, the same private subvolume and
isolation remain, without a disk-space ceiling. Admission records the accounting
mode; a change during execution or recovery refuses rather than silently
changing limits. Root recovery records stay outside scratch.
Simple-mode, rescanning, inconsistent, changed, or exceeded qgroup authority
fails closed.

Quota availability does not change the filesystem reserve and inspection
bounds. Launch retains a 5 GiB admission reserve, mutation retains a 1 GiB
emergency reserve, and `EDQUOT` or `ENOSPC` never advances semantic state.
Admission, mutation, checkpoint, exhaustion, and cleanup observations are
durable. Member retirement and qgroup removal use explicit recoverable states,
so interruption cannot silently reactivate exhausted authority or forget a
partially completed cleanup.

Checkpoint inspection is independently bounded to 512 MiB per file, 4 GiB
aggregate logical bytes, 100,000 entries, 10,000 changed paths, depth 128,
bounded paths, symlinks, hardlinks, and supported inode types. Oversized
sparse files are rejected from metadata before their contents are read.

Workflow command and verification profiles use absolute executable paths.
Those paths must exist when a selected profile requires them.

## Run limits

Every run stores its limits in `run.safety` at admission. Interactive launches
use the defaults below (`DEFAULT_WORKFLOW_SAFETY_CONFIGURATION`); a schedule
definition may carry its own `safety` object with the same fields.

| Field | Default | Bounds |
| --- | --- | --- |
| `concurrency` | 4 | Agent lanes and commands running at once (at most 64). |
| `maximumAgentLaunches` | 128 | Agent launches per run (at most 64 private SDK slots). |
| `memoryBytes` | 4 GiB | `memory.max` of each sandboxed process group. |
| `tasks` | 512 | `pids.max` of each sandboxed process group. |
| `cpuQuotaPercent` | 400 | `cpu.max` of each sandboxed process group. |
| `cpuWeight` | 100 | `cpu.weight` of each sandboxed process group. |
| `outputBytes` | 64 MiB | Command output retained per run. |
| `commandTimeoutMs` | 10 min | One command or verification check. |
| `runWallClockMs` | 6 h | The private control process, that is, the whole semantic run. |
| `agentWallClockMs` | 1 h | One agent lane, including its tools and waits for inference. |
| `inferenceRequestsPerAgent` | 200 | Model calls per agent lane, compaction included. |
| `inferenceCostStopCents` | 2000 ($20) | Run-wide estimated provider cost after which no new request starts. |
| `inferenceTimeoutMs` | 10 min | One provider request. |

A sandboxed process group is one agent lane, the control process, one command,
or one verification check. Root writes its cgroup limits once, before the
process starts. Its `RLIMIT_CPU` is the wall-clock deadline times the CPU quota,
so it cannot fire before the deadline does; children of an agent's `bash` tool
each get the same per-process limit. Fixed helper programs (proposal publisher,
measurement parser) keep 256 MiB and 32 tasks. The issued values
are recorded in each process's `intent.json` and `resources.json`.

The transient run unit caps the sum at 32 GiB, 4096 tasks and 800 % CPU.
Raising `concurrency` or the per-group budget beyond that is clamped by the unit.

Inference:

- The run-wide request bound is `inferenceRequestsPerAgent` times the SDK slot
  count. The host journal, the host channel and the owner relay all use it.
- The cost stop is checked before each request from reported usage; an
  in-flight request can exceed it.
- One context frame is at most 8 MiB, and responses are capped at 32,768
  output tokens before thinking. Sessions compact through the same budgeted
  transport.
- Lanes share one sequential provider channel. Provider retries are off: a
  failed request ends that agent's inference scope, and two consecutive
  failures stop new requests for the run.
- Prompt caching is on, as in interactive Pi: short retention and one cache
  key per agent lane. The host derives the key from the run and the
  root-issued lane, never from worker bytes.

Inference failures retain credential-safe diagnostics in the host journal and
failed run summary: stage, fixed reason code, request ordinal, observed HTTP
status, and allowlisted system/provider codes. Provider messages, response
bodies, headers, URLs and credentials are never copied into these diagnostics.
A failure before the provider HTTP hook is labelled `preparation`; this can
include SDK authentication or payload preparation, without an invented HTTP
status. Safe metadata survives the host-to-worker relay.

## Agent resources

Workflow agents do not load the interactive Pi home or extension code.
Nonempty extension selections refuse before discovery or preparation.
Launch preparation builds a model-only, content-addressed capsule.
Public endpoints accept only standard API prefixes, without credentials,
query strings or fragments; compatibility settings use a fixed scalar vocabulary.
The worker mounts that capsule read-only at `/runtime/capsule` and fails closed
instead of discovering ambient settings or packages.

Provider authentication stays outside the worker. SDK execution requires an
explicitly issued inference function and tool protocol. The tool socket
carries no provider credential or refresh operation. Missing inference
authority is an error, not permission to use ambient authentication.
SDK temporary output uses `TMPDIR=/state`, set before Node starts. Bash spill
logs remain in the agent's private scratch and outside project settlement.

The private run-ID launcher connects that inference function to a separate
UID-1000 host process. It uses the host's authentication files, checks the
admitted model against the host catalog, and relays bounded replies without
loading tools or authored code. See [host inference](tests/lab/HOST-INFERENCE.md)
for limits and validation. Public result projection remains separate.
The sealed host bundle registers the SDK's statically embedded OAuth flows;
it does not depend on OAuth modules beside the installed entry point.
Each admitted request reopens the SDK-owned authentication store and model
catalog. Failed refreshes cannot supply cached credentials to another request.
Cancellation prevents new requests and delivery; an already admitted SDK
refresh may finish to retain a rotated token. The worker has no refresh authority.

### SDK version

Workers bundle `@earendil-works/pi-coding-agent` **1.11.0**, the same version
as the installed Pi (`pi --version`). The host inference process and the
interactive Pi share `auth.json` and its lock, so both sides must run the same
SDK major. The release pins three SDK-derived values, and the build refuses
when any of them drifts from `node_modules`: the capsule Pi version
(`src/agents/resource-capsule-policy.ts`), the built-in tool schema hashes
(`src/agents/sdk-descriptor.ts`, also checked by
`tests/sdk-descriptor.test.ts`), and the patched extension-loader line that
seals the worker's virtual modules (`scripts/build-runtime.mjs`).

To follow a Pi upgrade, install the matching version and rebuild:

```fish
npm install --ignore-scripts --save-exact -D @earendil-works/pi-coding-agent@X.Y.Z @earendil-works/pi-tui@X.Y.Z
# Update the pinned values above, then build and test:
npm run check
```

The project `.npmrc` sets `min-release-age=7`. To follow a Pi release newer than
seven days, exempt only Pi's packages:
`'--min-release-age-exclude=@earendil-works/*'`.

[CHANGELOG.md](CHANGELOG.md) records which suites were run against each SDK version.

Useful host checks:

```fish
node --version
systemctl --user show-environment >/dev/null
test -r /sys/fs/cgroup/cgroup.controllers
test -x /usr/bin/systemd-run
test -x /usr/bin/systemd-analyze
test -x /usr/bin/setpriv
findmnt -no FSTYPE,TARGET --target $PWD
findmnt -no FSTYPE,TARGET --target ~/.pi/agent
```

## Installation

Install pinned development dependencies and validate the checkout:

```fish
npm ci
npm run check
```

`npm ci` builds production output under `dist/`. Pi initially loads a small
TypeScript bootstrap, then activates the compiled runtime. Coordinator and
agent implementations are separate release entry points.

For one session:

```fish
pi -e $PWD/index.ts
```

For normal use, keep this checkout at
`~/.pi/agent/extensions/workflows/`, or register its absolute directory:

```fish
pi install /absolute/path/to/workflows
```

Local package installation records the path; it does not copy the checkout.
After editing source, run `npm run build` and then `/reload`.
The extension is active only when the current build is sealed, that is, when
`/usr/lib/pi-workflows/releases/` contains its release hash. Otherwise it only
renders past workflow entries: it registers no tools, prompt lines or commands
(`/flow`, `/schedule`, `/goal`, `/execute-plan`) and does not poll the schedule
inbox. A rebuild that changes the release therefore turns the extension off until
that release is installed.
Builds consume a private copy of source, build tools and dependencies. Publication
atomically switches `dist` to a complete retained generation. Existing sessions
keep their resolved generation; failed builds leave the current pointer intact.
Older generations are retained, not automatically collected.

The root-side proposal boundary is built and installed through
`scripts/install-privileged-boundary.mjs`. It accepts only `guest` or
`disposable-host` admission and is intended for the isolated acceptance
environment until a separate production security review changes policy.
The installer itself and its sibling scripts must be independently trusted.
Installation requires `--manifest-sha256 sha256:DIGEST`, the SHA-256 of the exact
`release.json` approved in the separate build/review step. Do not obtain approval
from the candidate's self-reported hash. Candidate files are read as UID/GID 1000
with no supplementary groups, checked as data against that approved inventory,
and staged root-private before any candidate code executes. The approved bundles
contain no `node_modules`; private copies are verified and sealed before publication.
The fixed `capsule/` attachment point is retained by the inventoried
`capsule/.mountpoint` file. An unlisted empty build directory cannot supply a
runtime mount target: inventory-only staging would discard it. Release verification
refuses a missing attachment-point entry before an owner starts.
Installation serializes on a persistent kernel lock and stops admission before
changing fixed files. Every installation refuses opaque retained run/private
or schedule state, loaded coordinator/schedule services, and an occupied private
identity lease before stopping admission. The lease stays held through activation;
authority is rechecked after shutdown and before activation. Reconcile or explicitly
rebuild retained state first, including terminal records; this installer does not
dispatch historical releases or infer absence from an old database.
An interrupted installation leaves admission offline until an exact retry.

### Model authentication and routing

Host inference uses Pi's SDK-owned credential store and its lock. The store
must already exist as a private, single-link regular `auth.json` in the canonical
agent directory. Symlink aliases and missing stores refuse without repair or
another lock protocol. Each admitted request reopens the persistent store so
interactive login/logout and failed-refresh retries see current credentials.

By default, each agent profile uses Pi's currently selected model and thinking
level. Pin profile-specific routes in
`~/.pi/agent/workflow/routes.json`:

```json
{
  "routes": {
    "builtin:researcher": {
      "model": "openai-codex/gpt-5.6-luna",
      "thinking": "low"
    },
    "builtin:implementer": {
      "model": "openai-codex/gpt-5.6-luna",
      "thinking": "low"
    }
  }
}
```

The model must be an exact `provider/model` identifier in Pi's current model
registry. Valid thinking levels are `off`, `minimal`, `low`, `medium`, `high`,
`xhigh`, and `max`. Unspecified profiles retain the current-model default.

Launch preparation resolves exact model metadata outside the worker. The SDK
worker neither reads Pi authentication files nor receives provider credentials.
Its inference transport owns authentication externally. Network research
uses a separately supplied host mediator; it does not grant worker network
or credential authority.

### Research configuration

Agents with `network: "research"` (in `builtin:research`, `builtin:goal`
and `builtin:optimize`) call `web_search` through the host
process, which reads the same `~/.pi/agent/kagi.json` as the interactive
`web_search` tool. No workflow-specific copy of the key is needed:

```json
{ "apiKey": "<Kagi API key>" }
```

The file must be a regular, single-link file owned by you with mode `0600`.
An optional `baseUrl` accepts only a loopback `http://…/api/v1` endpoint, for
lab fixtures. `KAGI_API_KEY` in the environment is not used. When the file is
missing or invalid, launch preparation and schedule readiness refuse with
`Research unavailable: …` naming the file, before a run is admitted.

```fish
printf '{"apiKey": "%s"}\n' $KAGI_API_KEY | install -m 600 /dev/stdin ~/.pi/agent/kagi.json
```

### Storage and host paths

Workflow storage is split by authority and filesystem function.
`~/.pi/agent/workflow/` contains definitions and logical run state, but it is
not a complete inventory of files created by the extension.

#### Definitions and logical state

```text
~/.pi/agent/workflow/
├── *.flow.ts       user workflow definitions
├── registry.json   user definition exposure policy
├── routes.json     profile-to-model routes
├── drafts/
├── inbox/
├── locks/
├── projects/
├── runs/
└── schedules/
```

Trusted project definitions and profiles remain under `<project>/.pi/`.
Schedules also project reviewed service and timer units into
`$XDG_CONFIG_HOME/systemd/user/`, or `~/.config/systemd/user/` when
`XDG_CONFIG_HOME` is unset.

#### Physical Btrfs workspace stores

A private run (project-workspace authority) keeps its Btrfs objects in a
root-private workspace under the binding root:

```text
/var/lib/pi-workflows/bindings/
└── flow_<32 lowercase hex>.workspace-intake/
    └── workspace/
        ├── obj_…        Q (clean import), W, P, C and F subvolumes
        └── scratch/     private scratch subvolume; bounded when quotas are enabled
```

The workspace must be on the project's Btrfs filesystem: Q is imported there,
W and the captures are snapshots, and any enabled run qgroup is created there. Every
directory on the path is root-only; workers receive only fixed, idmapped views
of their own W and immutable inputs. An ordinary run keeps its immutable launch
snapshot in its own root-owned `trees/` directory below the run directory;
the storage user can read it but not change it.

Explicit run deletion currently refuses, so retained objects stay until an
operator removes them.

Do not modify these objects or remove them with ordinary `rm`. Their contents
include nested Btrfs subvolumes and root-owned recovery authority. Use
the lifecycle controls for runs and retain their evidence. A complete store
teardown is an administrative operation that requires all affected runs and
workflow services to be inactive.

#### Installed boundary and transient runtime

The reviewed root-side installation and active services also use paths
outside the Pi directory:

| Path | Purpose | Lifetime |
| --- | --- | --- |
| `/usr/lib/pi-workflows/` | Sealed releases and fixed native launchers. | Installation; old unreferenced releases are bounded and retired by later installations. |
| `/etc/pi-workflows/` | Sealed release attestation and launch environment. | Installation. |
| `/var/lib/pi-workflows/bindings/` | Root-owned run bindings, source receipts, cleanup intents, and terminal evidence. | Per run; retained after cleanup. Explicit deletion is unavailable. |
| `/etc/systemd/system/pi-workflow-*` | Fixed privileged services and sockets. | Installation. |
| `/workspace`, `/evidence`, `/outputs`, `/runtime`, `/state` | Fixed host mount targets used by transient services. | Created at installation; expected to be unmounted when inactive. |
| `/run/pi-workflows/`, `/run/pi-workflow*`, and workflow paths below `/run/user/1000/` | Broker sockets, authenticated agent socket, temporary views, and cleanup roots. | Runtime only; reconciled or removed when services and runs stop. |

See [WORKSPACE.md](WORKSPACE.md#physical-store-placement) for snapshot
placement and retention, and [ORCHESTRATION.md](ORCHESTRATION.md) for the
service boundary.

## Quick start

Inspect the installed definition and exact input contract before launch:

```text
/flow list
/flow explain builtin:research
/flow run builtin:research --args '{"question":"How does this repository persist state?"}'
```

Other common launches:

```text
/goal Find and explain the root cause of the flaky test
/execute-plan Implement the accepted parser cleanup and run the relevant checks
/flow run builtin:package-audit --args '{"packages":[{"id":"core","path":"packages/core"}]}'
```

Workflow names may omit their namespace only when unambiguous. Prefer exact
IDs such as `builtin:research` in scripts and durable instructions.

`/flow` (or Ctrl+Alt+W) opens the console. Runs list what each was asked.
Enter focuses a run; then ↑↓ walks its operations, Enter opens one (model,
usage, activity, handoff, failure), `t` switches to a timeline, `i` inserts a
completed run's result into the editor, `x` stops and `r` replays. Library
entries launch with `l`.

### Awaited and background launches

`/flow run` and `/flow fresh-run` default to `--await`.

- **Awaited** waits for `waiting`, `paused`, `completed`, `failed`, or
  `stopped`.
- **Background** (`--async`) returns after launch and posts one completion
  notification to the launching Pi session. It is available only in TUI and
  RPC modes.
- Closing or reloading Pi removes UI polling only. It does not stop
  systemd-owned runs.

Completion belongs to a persistent launch entry in the launching session's
branch. Sibling branches do not receive or acknowledge it. Returning to that
branch restores outstanding notifications, including terminal awaited handoffs.
Launching requires a saved conversation; send a message before a first-command
launch in a new session.
A terminal tool result or an explicit command receipt acknowledges a received
awaited result. Legacy runs without a branch anchor require manual inspection.
Run database format 18 persists this anchor and a semantic completion intent;
old databases are not migrated.

Before final physical completion, the runtime saves the exact returned JSON
value and root terminal key after all semantic work settles. Recovery uses
that result without reevaluating workflow control or launching more effects.
The older prepared proposal path resumes only this run's independently
validated atomic acceptance or committed read-only discard; it does not rebuild
retired W or execution views.
An interrupted private owner never uses this semantic record as physical
permission; `/flow reconcile` concludes it (see below).

Completion is submitted only while Pi is idle and its queue is empty.
Submission is not acknowledgment: only a persisted receipt in the active
branch suppresses later delivery. A lost submission can retry after Pi returns
to idle. Application conflicts and unapplied proposals remain explicit in
run attention, awaited model results and completion messages. Console proposal
attention reads validated, read-only per-run stores, never a project-wide copy.

`RUN` may be a full ID or an unambiguous hexadecimal prefix of at least four
characters:

```text
/flow status
/flow status RUN
/flow open RUN
/flow pause RUN
/flow resume RUN
/flow stop RUN
/flow stop-effect RUN OPERATION
/flow reconcile RUN
```

`/flow open` uses the paged inspector in TUI mode. RPC, JSON, and print modes
receive a bounded protocol envelope instead.

Workflows with agents or proposal writes run on the private route. Their
`run.sqlite` stays the admitted `queued` image; root publishes the outcome
under `/var/lib/pi-workflows/bindings/RUN.presentation/`. Every reader
(`/flow`, the console, schedules and the inbox) uses that one published status:
`running` while the unit is live, the published outcome once it ends, and
`waiting` with `private-run-reconciliation-required` when an admitted run ended
without one. An owner publishes nothing when it fails or is killed: the one
immutable outcome comes from the run itself or from reconciliation.

While the run executes, its unprivileged control process projects run.sqlite
with the ordinary projector and replaces `/state/presentation/live.json`. The
root owner relays each validated, re-sanitized copy to
`RUN.presentation/live.json`; the final picture is written before the
terminal record and never changes after it. The copy carries the operation
tree, structures, facets and agent telemetry, and no checkpoints, artifacts,
resources, replay sources, execution IDs or agent sessions. It is
presentation only: status and outcome still come from the terminal record,
and no replay, settlement or acceptance decision reads it. Tool receipts and
the console render it exactly like an ordinary run's projection.

Stop and reconcile are the only controls for these runs. Pause, resume,
stop-effect and respond refuse with an explicit message. `/flow open` shows the
result and a per-agent report (outcome, model, tokens, cost), and offers Stop
for a live run or Reconcile for one without an owner. Operation pages stay
private.

`/flow stop RUN` asks the privileged launcher to stop the unit. The root owner
receives SIGTERM, authored control commits `stopped`, lanes are cancelled and
drained, and the run publishes `stopped`. A second SIGTERM to the owner aborts
instead and leaves the run for reconciliation. A worker stuck in the kernel
(NFS, FUSE, a stuck ioctl) cannot be killed. After 30 seconds of failed
drain the run shows `private-run-wedged` with the stuck pids, their state and
wait channel. Stop still returns: systemd kills the owner one minute after the
request and fails the unit two minutes later. Until the stuck tasks exit, the
run cannot be reconciled and no other private run can settle or deliver.

`/flow reconcile RUN` concludes a run whose owner is gone. Root starts a fresh
owner that never relaunches authored code:

| Retained state | Result |
| --- | --- |
| Committed result, not yet delivered | Delivered as committed. |
| Committed settlement bundle | Settlement finished from the bundle, including a half-done live application. |
| Neither | `failed` with `interrupted-private-execution`; scratch is sealed. Nothing reached the project: the bundle commits before acceptance. |

Reconcile refuses while the unit is live (stop it first) and while an issued
worker task survives. A run that already has an outcome is left unchanged.
Everything retained stays as evidence.

### Human questions

`flow.ask()` durably moves a run to `waiting`. Review refuses `flow.ask` in a
workflow with agents or proposal writes and names the site: private runs have
no human response channel.

```text
/flow respond RUN
```

TUI mode presents the exact response dialog. Other modes first return a
challenge. Repeat the command with that challenge and a JSON value:

```text
/flow respond RUN --challenge sha256:... --value '{"action":"continue","guidance":"..."}'
```

The response is committed before the coordinator resumes. Stale challenges
are rejected.

## Scheduled workflows

`/schedule` is human/RPC-only. A schedule pins an exact reviewed launch
template and projects its calendar to a systemd user timer. SQLite, not the
timer, owns occurrence admission, idempotency, leases, overlap prevention,
failure blocking, and run identity.

A schedule requires:

- an installed workflow ID and schema-valid arguments;
- a systemd `OnCalendar` value ending in an explicit timezone;
- the same timezone through `--timezone`;
- a catch-up policy, defaulting to `once`; and
- at least one finite lease: `--max-runs`, `--valid-until`, or both.

```text
/schedule create nightly-research builtin:research --args '{"question":"Summarize changes since yesterday"}' --calendar "*-*-* 09:00:00 UTC" --timezone UTC --catch-up once --max-runs 30 --valid-until 2028-01-01T00:00:00.000Z
/schedule confirm create sha256:...
```

New and changed schedules remain paused. Inspect and control them with:

```text
/schedule list
/schedule inspect SCHEDULE
/schedule pause SCHEDULE
/schedule resume SCHEDULE
/schedule unblock SCHEDULE
/schedule run-now SCHEDULE
/schedule replace SCHEDULE NAME WORKFLOW --calendar VALUE --timezone ZONE --max-runs N
/schedule renew SCHEDULE --max-runs N --valid-until ISO
/schedule delete SCHEDULE
/schedule doctor
```

Replacement, renewal, and deletion each require an exact review challenge.
Pausing or deleting a schedule revokes future launches but does not stop an
already admitted run. Three consecutive launch failures block a schedule.
One schedule never overlaps itself, launch spacing is at least 15 minutes,
and the host admits at most four nonterminal scheduled runs globally.
Overlap and the global count use the published status of private runs, so a
finished scheduled agent run frees its slot.

An admitted occurrence keeps its run identity and consumed budget even when
dispatch is not acknowledged. The runner inspects the exact coordinator unit
after a lost response. Active/already-running dispatches clear the failure count;
unconfirmed dispatches persist their error and observed unit state and trip the
breaker at three. Autonomous recovery then stops retrying that run until a human
unblocks the schedule. Schedule database format 3 retains the dispatch journal
and unique timer delivery identities;
old schedule databases must be rebuilt rather than migrated.

Timer admission requires the realtime elapse and a definition hash captured
before waiting for the schedule lock. Repeated invocation IDs or repeated
generation/elapse pairs reuse the original disposition without another run or
lease decrement, including after completion or expiry. Alternate invocation
IDs are retained too, with a limit of 64 per occurrence. Deliveries at or before
the latest persisted authority update refuse; pause/resume and replacement
cannot authorize an older elapse. Missing realtime evidence refuses. A manually
started service instance alone does not grant a timer occurrence.

Schedule mutation, global admission and unit projection use descriptor-held
kernel locks. Crashes release ownership; old PID-lock directories are inert.
Lease expiry is checked at the serialized reservation, after any wait.
An already committed reservation retains its run identity after expiry.

An accepted replacement stores its complete template and capsules before
its intent. Startup can finish it without the original session or source,
leaving the schedule paused. Deletion retains revocation outside the schedule
tree, detaches the validated tree, and resumes permission-aware garbage removal.
Owned systemd units refuse loaded drop-ins rather than silently deleting them.

Scheduled attention is projected into a project-scoped inbox:

```text
/schedule inbox
/schedule inbox --all
/schedule inbox inspect ITEM
/schedule inbox ack ITEM
/schedule inbox clear ITEM
```

Inbox disposition does not alter the underlying run or schedule evidence.
The inbox never injects a message into an LLM turn. Completion of a private
run comes from its published outcome.
An open TUI session reconciles durable sources every two seconds. Attention
uses the reviewed human project, even when storage belongs to an ancestor
subvolume or the schedule has since been deleted.

See [ORCHESTRATION.md](ORCHESTRATION.md) for systemd ownership and durable
execution behavior.

## Bundled workflows

| ID | Input summary | Behavior |
| --- | --- | --- |
| `builtin:research` | `question`; optional keyed `angles` | Researches independent angles, synthesizes, challenges, and revises. Read-only. |
| `builtin:package-audit` | One to twelve `{ id, path }` packages | Inventories packages concurrently and produces risks, test plans, and portfolio priorities. Read-only. |
| `builtin:goal` | `objective` | Pursues one objective through bounded handoffs, corrections, and automatic settlement. |
| `builtin:execute-plan` | `objective` | Creates a stable plan, executes it in one workspace, and settles the resulting proposal. |
| `builtin:optimize` | Objective, write paths, evaluator, metrics; optional sampling and iteration limit | Performs bounded optimization and retains the accepted best proposal. |

The retained `coding` source is under `src/builtins/disabled/`; registry
discovery does not list or run it.

`goal` and `execute-plan` return a workflow-owned `status`, `executionSummary`
and `nextWork` alongside the narrative `summary`. Plan results also retain
their point ledger; goal results retain outputs and an explicit blocker.
Incomplete, blocked, failed and budget-exhausted work cannot be relabelled by
the summary agent, which has read-only access. Completed plan IDs are final:
corrections need new IDs; retaining an unchanged completed ID does not rerun it.
An empty plan is complete; skipped unfinished points remain incomplete.

These objective statuses are distinct from runtime completion and application.
Automatic settlement still applies useful partial proposals when their
configured verification and live conflict checks pass. An incomplete objective
does not imply rollback, and an applied proposal does not imply objective completion.

Use `/flow explain ID` for the exact schema. The three mutation built-ins
require the discoverable `builtin:coding` verification profile. Any reviewed
`user:` or trusted `project:` definition with `access: "write"` receives the
same automatic settlement authority. The two read-only built-ins discard
their private workspaces without verification.
There are no bundled measurement profiles; `builtin:optimize` requires an
exact trusted profile supplied in its input.

Comparable evaluators are independent Node bundles. A profile declares
`"evaluator": {"entry": "eval/benchmark.mjs", "files": ["eval/benchmark.mjs", "eval/helper.mjs"]}`
and uses `"argv": ["/usr/bin/node", "eval/benchmark.mjs"]`. Paths are relative
to the project root. Declare every relative-import dependency; the trusted
evaluator uses Node builtins and the declared bundle. The owner copies these
files from immutable Q into a separate read-only `/inputs/evaluator` tree.
Caller write paths must not include evaluator resources. The evaluator can
explicitly read or execute candidate code as its subject, with the original
launch cwd; that code is not a trusted evaluator dependency.
Profiles without a bundle or with Node/library injection variables refuse.
Bundle hashes and Node/ELF and installed-package identities bind comparisons;
package changes during a series refuse. See `SECURITY.md` for the limits.

## Definitions and exposure policy

Definitions come from three namespaces:

| Namespace | Directory | Trust |
| --- | --- | --- |
| `builtin` | `src/builtins/*.flow.ts` | Shipped with the extension. |
| `user` | `~/.pi/agent/workflow/*.flow.ts` | Available to all projects. |
| `project` | `<project>/.pi/workflows/*.flow.ts` | Available only after project trust. |

Installed identity is `namespace:filename`, not authored metadata. Names must
match `^[a-z][a-z0-9_-]{0,63}$`.

Each workflow directory may contain one strict `registry.json`:

```json
{
  "model": ["release", "triage"]
}
```

Entries in `model` are callable through the model-facing tool. Other valid
definitions remain human-callable. A missing policy makes the namespace
human-only. Unknown fields, unsafe files, missing definitions, and interrupted
promotion fail closed.

Project definitions, profiles, and drafts are unavailable before Pi trusts
the project. Registry refreshes, promotion, context changes and the next model
turn refresh the tool's union schema. Already-pending calls keep their advertised
definition and policy identities; changed definitions require a new call.
Console confirmation also binds the prepared resource snapshots, so changes
while the dialog is open require another review.

## Authoring `.flow.ts`

Workflow source is strict, erasable TypeScript with one virtual module:

```ts
import { agent, schema as s, workflow } from "pi/workflows";

const Finding = s.object({
  summary: s.string({ minLength: 1, maxLength: 4_000 }),
  paths: s.array(s.safePath(), { maxItems: 64 }),
});

const inspect = agent({
  profile: "builtin:reviewer",
  output: Finding,
});

export default workflow({
  description: "Inspect one objective without changing the project.",
  input: s.object({
    objective: s.string({ minLength: 1, maxLength: 20_000 }),
  }),
  output: Finding,

  async run(flow, input) {
    const result = await flow.agent(inspect, {
      prompt: input.objective,
    });
    return result.output;
  },
});
```

`workflow-api.d.ts` is the canonical editor and compiler contract. Validation
performs strict TypeScript checking, strips types, parses the JavaScript, and
derives static authority without invoking `run()`.

### Source rules

- Use one default `workflow({...})` export and the exact `pi/workflows`
  import.
- Workflow code has no ambient filesystem, process, environment, socket,
  clock, randomness, code-generation, or workflow-launch access.
- Agent and command descriptors are statically declared contracts.
- Ordinary branches, bounded loops, local helpers, mutation, and
  `try`/`catch` are supported.
- Effectful helpers form a finite, nonrecursive call graph.
- Use keyed `flow.parallel()` or `flow.map()` instead of unstructured promise
  concurrency.
- Concurrent callbacks cannot mutate captured outer state or share mutable
  workspace authority.
- Artifacts and workspace values are host-minted capabilities, not forgeable
  JSON shapes.

The schema facade provides `string`, `number`, `integer`, `boolean`, `literal`,
`enum`, `nullable`, `optional`, `array`, `object`, `union`, `record`, `id`,
`safePath`, `json`, `measurementProfile`, and `raw`.

### Descriptors and effects

`agent({...})` fixes a trusted profile, output schema, `read` or `write`
workspace access, `none` or mediated `research` network authority, and
optional reviewed instructions. Static review derives private workspace
authority from project access and automatic settlement authority from
`access: "write"`; workflow identity does not grant either capability.

`command({...})` fixes a command profile, output mode, read-only or temporary
effect, failure policy, and title. Runtime arguments replace complete reviewed
argv tokens only. They never choose an executable or pass through a shell.

| Operation | Meaning |
| --- | --- |
| `flow.agent` | Runs a pinned profile/model/tool set. Success requires a validated `finish_work` receipt. |
| `flow.command` | Runs one pinned argv profile in a supervised service. |
| `flow.parallel` | Runs statically named child lanes with bounded concurrency. |
| `flow.map` | Runs keyed items with stable output order and explicit failure policy. |
| `flow.ask` | Suspends for a schema-validated human response. Not available with agents or proposal writes. |

Proposal capture, inventory, fixed host selection, projection, verification,
settlement, and live apply are host-owned parts of proposal agent operations.
They are not public workflow effects. See [WORKSPACE.md](WORKSPACE.md).

## Profiles and pinned resources

Selectors use `builtin:name`, `user:name`, or `project:name`. A namespace may
be omitted only when the result is unambiguous.

| Resource | User location | Trusted project location |
| --- | --- | --- |
| Agent profiles | `~/.pi/agent/agents/NAME.md` | `.pi/agents/NAME.md` |
| Command profiles | `~/.pi/agent/commands/NAME.json` | `.pi/commands/NAME.json` |
| Verification profiles | `~/.pi/agent/verifications/NAME.json` | `.pi/verifications/NAME.json` |
| Measurement profiles | `~/.pi/agent/measurements/NAME.json` | `.pi/measurements/NAME.json` |

Registries reject symlinked roots or files, duplicates, unknown fields,
oversized values, and malformed profiles.

Agent profiles can only narrow this tool vocabulary:

```text
read grep find ls
edit write delete_file workspace_command
web_search
```

The actual catalog is the intersection of profile policy, descriptor
workspace/network authority, and the executor's fixed schemas.
`workspace_command` always starts a separate networkless service.

## Draft review and promotion

Draft revisions live under `~/.pi/agent/workflow/drafts`. User drafts are
global; project drafts require project trust and bind the canonical project.

The model can create, validate, and compare-and-swap replace inert drafts:

```text
workflow_draft { action: "create", namespace, name, source }
workflow_draft { action: "validate", namespace, name }
workflow_draft { action: "replace", namespace, name, expectedDraftHash, source }
```

Only a human can promote:

```text
/flow drafts
/flow validate user:my-workflow
/flow promote user:my-workflow --exposure human
/flow promote user:my-workflow --exposure model
/flow discard-draft user:my-workflow --expected-hash sha256:...
```

Promotion binds the draft, installed preimage, static review, current policy,
target exposure, and exact challenge. Source and registry replacement use a
recoverable fail-closed transaction.

## Replay and evidence

Same-run recovery re-executes exact admitted workflow code and consumes
settled calls from durable state. Cross-run replay starts fresh from the
source run's input:

```text
/flow fresh-run SOURCE_RUN
/flow fresh-run SOURCE_RUN --args '{"question":"revised input"}'
```

There is no checkpoint replay: private runs keep their checkpoints privately,
and ordinary runs keep no workspace graph to restore.

Every completed agent has one canonical `boundary.json`. It binds the exact
instruction and invocation, typed result, handoff, transcript, retained
activity and tool receipts, resource observations, published artifacts,
private notes, causal input index, and physical checkpoint. The durable
handoff stores this boundary hash.

Downstream agents receive each visible boundary below
`/inputs/incoming/…`. Artifact bodies are materialized under `artifacts/`;
the transcript, tools, resources, activities, notes, result, handoff, and
producer boundary remain separate from `/workspace`. The causal
`/inputs/index.json` binds every incoming boundary hash and joined
checkpoint hash. Evidence is mounted read-only and never enters proposal
projection.

Terminal settlement retires mutable authority but retains immutable
checkpoints and their quota charge. There is no run deletion: retained
evidence, Btrfs objects and run quotas stay until storage is rebuilt. Back up
evidence that matters before rebuilding storage. There are no compatibility
migrations for old schemas.
See [ORCHESTRATION.md](ORCHESTRATION.md#durability-and-replay) and
[WORKSPACE.md](WORKSPACE.md#terminal-evidence-and-cleanup).

## Development and verification

Run builds sequentially because concurrent builds share `dist/`:

```fish
npm run build
npm run typecheck
npm run typecheck:flows
npm run test:unit -- --no-file-parallelism
npm run test:production
npm run test:source-audit
npm run test:schedule-systemd
git diff --check
```

`npm run check` runs the static, production, source-audit, schedule-systemd,
and unit gates. Production smoke includes a fresh standalone Pi session that
checks tool registration, draft validation and replacement, and launch
preparation without credentials, inference or privileged admission.
These gates validate replay contracts and recovery state
machines but do not prove cross-run Btrfs replay on this host. Kernel-level
proposal acceptance additionally belongs in
the isolated Linux validation environment. It must finish with disposable
runs, mounts, stores, releases, credentials, and network access removed.
The destructive quota probe is separate from `npm run check`:

```fish
sudo --preserve-env=PI_WORKFLOW_PRIVILEGED_ADMISSION,PI_WORKFLOW_QUOTA_SCRATCH_ROOT \
  npm run test:disposable-host-quota
```

It requires `PI_WORKFLOW_PRIVILEGED_ADMISSION=disposable-host`, root, an
installed physical broker and Btrfs worker that exactly match the built
release, and about 7 GiB of disposable scratch space. Set
`PI_WORKFLOW_QUOTA_SCRATCH_ROOT` to a large disposable filesystem when `/tmp`
is too small.

The probe uses the built quota, snapshot, and deletion clients through the
installed privileged broker. It proves deterministic 4 GiB qgroup admission,
snapshot inheritance across Q/W/S/R/P/C/F, retained-S charging, independent
auxiliary filesystem authority, aggregate kernel `EDQUOT`, quota-free
`ENOSPC`, broker-restart recovery, idempotent removal, rejection of a hostile
pre-existing qgroup, and the quota-disabled `run-without-limit` path. It fails
if a qgroup, subvolume, mount, or image leaks.
