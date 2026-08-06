# Workflow orchestration

This document describes durable execution, process ownership, privileged
brokers, systemd control, scheduling, release installation, and startup
performance.

Filesystem authority and the Q/W/P/C/F data plane are documented in
[WORKSPACE.md](WORKSPACE.md). Security requirements and non-goals are
normative in [SECURITY.md](SECURITY.md).

The implementation targets one Linux workstation. It optimizes for the exact
systemd/Btrfs environment in use rather than portability or compatibility
with old storage formats.

## Execution domains

The runtime separates semantic decisions from physical authority:

| Domain | Identity | Authority |
| --- | --- | --- |
| Pi extension and UI | Interactive UID/GID 1000 | Definition discovery, launch preparation, presentation, human commands, and user storage. |
| Ordinary coordinator and effects | systemd user services | Read-only workflow semantics, agents, commands, verification, and measurements under user-manager policy. |
| Proposal launch broker | root system service | Exact run admission, release validation, source capture, root binding publication, coordinator submission, and terminal reconciliation. |
| Proposal semantic coordinator | UID/GID 1000 system service | Workflow semantics and run/proposal database execution. `NoNewPrivileges=yes`, empty bounding and ambient capability sets. |
| Proposal writer | UID/GID 2000 system service | One admitted read-write project-only W view and a bounded mutation protocol. |
| Physical broker | root native system service | The only long-lived process retaining `CAP_SYS_ADMIN`; dispatches fixed descriptor-bound workers. |
| Agent/provider worker | UID/GID 1000 hardened service | Pinned provider/model/tools, read-only workspace views, bounded session and output paths. |
| Schedule timer worker | systemd user service | One fixed schedule ID; durable occurrence admission remains in SQLite. |

Root does not execute workflow TypeScript. The semantic proposal coordinator
has the same storage identity as run databases and no capabilities. Privileged
filesystem and system-manager operations cross the reviewed physical API.

## Run preparation

A launch resolves and freezes:

- installed workflow identity, source, executable transform, schemas, static
  review, and policy revision;
- exact validated input;
- project root, working directory, trust state, and filesystem identity;
- profiles, routes, models, tools, executors, and environments;
- replay authority, if any;
- resource and safety limits; and
- launch actor and delivery mode.

The materializer writes a self-describing `flow_<32 hex>` directory with a
small canonical context and `run.sqlite`. Proposal-native runs also receive
`proposal.sqlite`, `proposal-evidence/`, and a v3 proposal context containing
semantic host paths and declared auxiliary roots. Physical Q authority is
deliberately absent until root admission.

New proposal runs persist the already reviewed stripped program, derived
operations, and helpers. The coordinator reconstructs that admitted program
without rerunning the TypeScript frontend. Unpublished SQLite and context
state share one Btrfs durability barrier.

Before privileged handoff, the run database incorporates its WAL state so root
observes one stable authority.

## Launch paths

### Ordinary workflows

Read-only workflows and schedules use the systemd user manager. The user
manager owns coordinator and subordinate effect lifetime. Closing Pi only
stops presentation polling.

Ordinary transient services use fixed executables and argv, a cleared
environment, cgroup limits, network policy, and narrow filesystem paths.
There is no host-process fallback.

### Proposal-native workflows

Only these installed built-ins may request privileged proposal routing:

```text
builtin:coding
builtin:execute-plan
builtin:goal
builtin:optimize
```

The public launch socket accepts exactly:

```text
launch-v1 flow_<32 lowercase hex>\n
```

This is a 48-byte frame. The native gate validates `SO_PEERCRED` UID/GID 1000,
rejects trailing input, and forwards only the run ID. Callers cannot select
paths, executables, environment, identities, unit properties, or physical
operations.

The persistent launch service:

1. verifies the fs-verity-sealed release identity loaded at startup;
2. validates the exact run root, database inode, proposal workflow authority,
   canonical invocation/context records, and test admission mode;
3. compares source, executable, definition, and snapshot hashes with the
   install-time authority table;
4. writes a root-owned durable run binding;
5. derives and snapshots the primary and declared auxiliary source roots;
6. publishes the canonical source receipt;
7. submits the capless UID-1000 semantic coordinator through the reviewed
   D-Bus manager; and
8. returns only the bounded launch response.

Complete source and dependency verification happens at installation, not on
each launch. Full semantic validation still occurs in the unprivileged
runtime.

The checked-in release and all proposal policies require
`productionAdmission: false`. A successful guest launch is not production
authority.

## Privileged physical API

The physical broker listens on a root-owned `SOCK_SEQPACKET` Unix socket. Root
clients are admitted directly. UID/GID 1000 is admitted only from the exact
system cgroup:

```text
pi-workflow-proposal-coordinator-<run>.service
```

The installed canonical API manifest binds broker, client, worker, source,
protocol, capability, and operation hashes. Requests are bounded and use
fixed grammars or inherited descriptors.

Reviewed operations cover:

- exact Btrfs subvolume retirement from an already opened parent descriptor;
- idmapped view creation, inspection, grafting, detachment, and private-root
  retirement;
- no-file-data Btrfs send collection from exact source, target, and output
  descriptors;
- derived Btrfs snapshot and store work;
- proposal writer launch and lifecycle;
- inventory collection and capless parsing;
- projection publishing; and
- fixed systemd unit submission, inspection, freeze, thaw, stop, kill, and
  reset.

The broker chooses installed native workers by role. Callers cannot supply a
worker path. Workers receive only reviewed argv and inherited descriptors,
drop capabilities to the operation-specific set, and return bounded typed
results.

`CAP_SYS_ADMIN` remains only in the small native physical broker because
idmapped mounts and exact Btrfs deletion require it. The broader Node launcher
and semantic coordinator do not have it.

## Direct systemd control

Privileged proposal lifecycle control uses a reviewed native `sd-bus`
manager, not `systemd-run` or `systemctl`.

It implements typed calls for:

- `StartTransientUnit`;
- `GetUnit`;
- `FreezeUnit` and `ThawUnit`;
- `StopUnit`;
- `KillUnit`; and
- `ResetFailedUnit`.

Transient unit names, executable paths, identities, properties, and resource
limits are fixed or derived from the exact run. Signal-assisted waits retain
one bus connection and wake on unit changes instead of polling through
subprocesses.

The proposal coordinator unit runs as UID/GID 1000 with
`NoNewPrivileges=yes`, no supplementary authority, and zero effective,
permitted, inheritable, bounding, and ambient capabilities. Credential and
cgroup assertions run before semantic execution.

The writer and subordinate proposal services are independently identified and
inspected. Settlement requires process and mount absence at the relevant
handoff boundaries.

Ordinary user-manager effects and schedule administration retain their
separate user-level substrate. Direct privileged D-Bus control does not grant
models or workflows general systemd authority.

## Semantic execution

Workflow source executes in a dedicated bounded control worker rather than in
the Pi extension process. The worker receives the admitted stripped program
and communicates through typed host messages.

The control realm has:

- frozen globals;
- no ambient imports, process, filesystem, network, environment, clock,
  randomness, or workflow launching;
- string and Wasm code generation disabled;
- memory and message bounds;
- a synchronous-segment watchdog; and
- host-enforced operation and concurrency limits.

The coordinator owns all effects. It validates capabilities and arguments,
records intent, executes or reopens the physical operation, records the
receipt, and returns a branded semantic result.

### Proposal-native iteration

One Q→W→P→C→F lifecycle may contain multiple semantic worker turns before
P is captured. `execute-plan` keeps a bounded plan ledger, presents each
revision through `flow.unroll` and `flow.item`, and permits bounded replanning
against the same W. `goal` keeps bounded read-only handoffs, proposal-worker
handoffs, reviews, and correction attempts. Only the final proposal producer
commits `producer_handoff`; intermediate workers cannot settle or capture P.

`optimize` uses two proposal-specific host effects:

- `measureProposal` freezes W, snapshots the primary and independently
  snapshotted auxiliary roots, inventories the immutable checkpoint, and runs
  the pinned evaluator against a disposable read-only view; and
- `settleExperiment` either records the policy-eligible checkpoint as the new
  best authority or restores the prior accepted checkpoint through the
  mediated writer and verifies the restored Q-relative inventory exactly.

Measurements and settlements are a linear pair: a second measurement cannot
start while one is unsettled, and no intervening workflow operation may
separate a measurement from its disposition. Rollback copies only the bounded
Q-relative paths changed by the candidate or accepted-best checkpoint.

Metric policy, sampling, evaluator, environment, admitted write paths,
observations, checkpoint authority, disposition, and rollback receipt are
durable operation evidence. Experiment checkpoints are internal siblings of
W, never alternate proposal lifecycles. They are retired before P capture,
with terminal close as a recovery fallback. The accepted best remains in W
for the one final P capture.

An explicit empty producer handoff is allowed only with
`intendedPaths: []`. The host then captures and inventories P. Completion
fails closed unless the immutable inventory proves Q and P have no semantic
differences. Change-bearing handoffs retain the intended-path precheck.

### Structured concurrency

Every sequential scope has an encounter cursor and causal chain. Keyed
`parallel` and `map` lanes have independent scopes and deterministic joins.
The host bounds branch count, authored concurrency, physical effect
concurrency, operations, and agent launches.

Cancellation is structured. A failed branch follows the declared fail-fast or
collect policy, subordinate services receive bounded termination, and
settlement remains in durable state.

### Human control

Pause, resume, stop, stop-effect, and `flow.ask()` responses are database
requests. The coordinator drains them and exits at a durable
waiting/paused/terminal boundary.

SQLite remains the durable control authority. The coordinator watches the
database directory through Linux `inotify` and compares
`PRAGMA data_version`, so commits from another connection wake it while its
own persistence does not cause control-queue scans. The 60-second coordinator
heartbeat includes a recovery drain for a lost filesystem notification.
Control clients wait on the same commit edge and race it against event-driven
systemd inactivity, relaunching a coordinator only after its prior unit exits.

Human control belongs to the primary Pi session or exact RPC challenge. Model
tools cannot promote drafts, create schedules, answer questions, or delete
runs.

## Agent execution

Each agent operation pins:

- one semantic profile;
- exact provider, model, and thinking route;
- fixed tool schemas;
- snapshot or proposal workspace authority;
- none or mediated research-network authority;
- output schema and artifact limits; and
- cgroup and process policy.

The SDK worker uses in-memory execution settings, an explicit Pi resource
loader, and a run-owned parentless session. It loads enabled trusted user and
project extensions, including their handlers and tools, from read-only
resources. It excludes the workflow extension and the reserved `workflow` and
`workflow_draft` tools. It does not discover skills, prompts, themes, or
project context. Extension selection is currently global rather than a
profile-specific immutable allowlist.

Proposal providers receive a read-only project view. Mutation goes through the
separate writer service. Local `read`, `grep`, `find`, and `ls` are bounded
workspace mediators. `workspace_command` starts a separate networkless
service. Fixed web tools are coordinator-mediated. Trusted extensions can add
broader shell, network, or read tools within the hardened agent service.

Success requires a committed `finish_work` receipt whose payload validates
against the admitted schema. Progress, logs, and artifacts are evidence but
not completion authority. Tool-call IDs are idempotent; a conflicting replay
fails.

Provider retries and worker crashes append to the same session. A missing
receipt after a crash is quarantined rather than blindly repeated. Session
size, protocol receipts, artifacts, tool output, clean yields, and retries are
bounded.

## Durability and replay

`run.sqlite` owns ordinary run semantics. Proposal-native runs additionally
use `proposal.sqlite` for transition, inventory, selection, verification,
settlement, and application records. SQLite uses WAL, foreign keys, full
synchronization, bounded busy timeouts, short `BEGIN IMMEDIATE`
transactions, and revision compare-and-swap.

Canonical JSON and filesystem bodies are accepted only through exact records,
hashes, and authority checks. Corrupt or unsupported state fails closed.

Same-run recovery re-executes the admitted control program and consumes
settled operations. An effect that physically settled before a coordinator
crash is not reissued solely because its semantic caller restarted.

Cross-run replay is explicit, causal, and prefix-only per scope. It binds
source, input, resources, artifacts, workspace authority, prior call key, and
join structure. Failed, incomplete, quarantined, or nonreplayable effects run
fresh. Proposal producer and receiver calls are nonreplayable across runs.

Terminal proposal cleanup is a privileged post-result operation. A durable
root-owned evidence intent precedes snapshot deletion, and launcher startup
reconciles interrupted cleanup. See
[WORKSPACE.md](WORKSPACE.md#terminal-evidence-and-cleanup).

## Scheduling

Scheduling is human/RPC command authority. No model-facing tool can create,
confirm, enable, replace, renew, unblock, or delete a schedule.

A schedule pins:

- exact workflow source and executable transform;
- arguments, profiles, routes, models, resources, and safety policy;
- project root/device/inode/trust binding;
- calendar, timezone, catch-up policy, and finite lease; and
- current unattended readiness.

Creation, replacement, renewal, and deletion use session-bound exact
challenges. Newly created or changed authority remains paused until resume
revalidates it.

systemd stores only persistent wakeup authority. A timer invokes a fixed Node
entry with one schedule ID. It contains no prompt, credential, arbitrary
executable, or Pi session. The worker verifies its exact user-service cgroup
and `INVOCATION_ID`.

SQLite owns occurrence admission and preallocated run identity:

- one schedule cannot overlap itself;
- launches are at least 15 minutes apart;
- at most four machine-global scheduled runs are nonterminal;
- finite leases cap runs and/or time;
- three consecutive launch failures block the schedule; and
- corrupt or unavailable global evidence denies admission.

`Persistent=yes` may admit one missed occurrence when the user manager returns
if catch-up is `once`. Without lingering, timers do not run while the user
manager is absent. Powered-off systems and unavailable encrypted mounts or
networks remain unavailable.

### Schedule recovery

The user-manager startup reconciler:

- completes interrupted unit projections and deletions;
- resumes preparing occurrences;
- relaunches missing coordinators for queued or running scheduled runs;
- leaves waiting and paused runs dormant; and
- reconstructs missed inbox projections.

One schedule's failure does not block unrelated recovery. Generated unit files
and schedule databases must not be edited manually.

The project-scoped inbox is a content-addressed projection of run, occurrence,
and schedule ledgers. Acknowledging or clearing an inbox item never changes
its source evidence.

## Release build and installation

The build verifies the full pinned dependency tree, then produces
deterministic esbuild bundles for seven runtime entry points plus the
Photon/Wasm body and bundled TypeScript library catalog. Installed releases do
not contain `node_modules`.

The root installer:

1. verifies the complete build and dependency inventory;
2. installs a content-addressed root-owned release;
3. enables fs-verity on every installed release file;
4. writes and seals a v2 release attestation binding the manifest,
   bundles, seal catalog, file count, byte count, and policy;
5. installs and seals fixed native workers, systemd units, and launch
   configuration;
6. prewarms a bounded root-owned read-only Node compile cache;
7. restarts brokers so cached release identity cannot survive replacement;
   and
8. publishes the exact proposal authority table for the four permitted
   proposal-native built-ins.

The native launch gate requires valid fs-verity measurements for the
attestation, release manifest, and privileged runtime entry before starting
Node. Per-launch verification checks the small root-owned identity rather
than walking release dependencies.

A validated bundled release contained 280 regular files rather than an
installed dependency tree of approximately 20,000 files. Its nine runtime
artifacts occupied approximately 46.8 MiB; the complete sealed release was
approximately 51.9 MiB.

## Startup performance

Timing boundaries matter:

- **materialization** starts inside an already running Node process after
  registry and invocation-template preparation;
- **launch request** starts immediately before the privileged socket request;
- **first agent telemetry** proves local worker startup, not provider or model
  readiness;
- **first model token** additionally includes provider authentication and
  model transport after the request, but is still not cold Pi startup.

The latest detailed local trace measured:

| Stage | Time |
| --- | ---: |
| Durable run materialization | 171.19 ms |
| Admission and coordinator startup | 303.72 ms |
| Coordinator semantics through writer planning | 301.27 ms |
| Writer service and security validation | 329.41 ms |
| Agent configuration and process startup | 501.14 ms |
| Materialization through first agent telemetry | approximately 1.61 s |

Five-run materialization medians were 184.50 ms for an empty fixture and
183.14 ms for a 10,000-file fixture. Project-file-count scaling is no longer
the bottleneck.

Warm direct-D-Bus unit inspection and transient coordinator submission were
approximately 2.72 ms and 3.23 ms. Install-time compile-cache prewarming
reduced repeated standalone agent startup to approximately 250–270 ms, but
writer/systemd startup, session construction, and SDK loading still dominate
agent readiness.

A separate minimal authenticated `openai-codex/gpt-5.6-luna` acceptance call
with reasoning disabled observed a first token at approximately 1.785 s. That
test used read-only mounted credentials and no fallback model.

The original 300–500 ms agent-ready objective is not met. Further work should
evaluate a persistent preloaded agent worker and lazy or consolidated writer
startup. Isolation, credential, cgroup, view, durability, and fs-verity checks
must not be removed merely to improve timing.

A true cold `/usr/bin/pi` measurement through registry loading, invocation
preparation, authenticated model connection, and first token remains
outstanding.

## Operational inspection

Useful read-only commands:

```fish
systemctl --user list-units 'pi-workflow-*.service'
systemctl --user list-timers 'pi-workflow-schedule@*.timer'
systemctl --user status pi-workflow-schedule-reconcile.service
systemctl status pi-workflow-privileged-launch.service
systemctl status pi-workflow-physical-broker.service
journalctl --user-unit pi-workflow-schedule-reconcile.service
```

Do not edit run databases, proposal databases, receipts, bindings, schedules,
or generated units in place. Preserve affected storage before investigating a
failure. Use `/flow`, `/schedule`, and startup reconciliation to perform
supported lifecycle operations.

## Remaining acceptance work

The implementation has guest acceptance for primary and auxiliary mutation,
applied/conflicted/rejected settlement, terminal cleanup and restart recovery,
the native physical API, capless UID-1000 semantics, direct D-Bus control,
fs-verity-sealed bundles, a real user-manager schedule, and one authenticated
model request.

The remaining performance matrix is:

- warm and cold runs under an ordinary `@home` directory;
- a project under `@Projects`;
- a dedicated project subvolume;
- declared auxiliary roots;
- a million-file ancestor;
- complete coordinator, writer, agent, authenticated model, and first-token
  boundaries; and
- one consolidated rerun against the final release after all acceptance
  fixes.

Production admission remains a separate security decision after that matrix;
it is not an automatic consequence of passing it.
