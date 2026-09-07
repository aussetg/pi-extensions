# Workflows for Pi

`workflows` is a Pi extension for running reviewed TypeScript workflows as
durable, named jobs on one Linux workstation. Workflow source uses ordinary
TypeScript control flow. The runtime owns effects, persistence, structured
concurrency, proposal authority, replay, scheduling, and human control.

This is intentionally not a portable or multi-tenant workflow engine. It is
built for one systemd/Btrfs Linux host and has no fallback execution paths.

## Documentation

- [WORKSPACE.md](WORKSPACE.md) describes snapshot authority, Q/W/P/C/F
  proposal objects, auxiliary roots, publication, live apply, evidence, and
  cleanup.
- [ORCHESTRATION.md](ORCHESTRATION.md) describes process identities, durable
  execution, systemd ownership, privileged brokers, schedules, releases, and
  measured startup behavior.
- [SECURITY.md](SECURITY.md) is the normative threat model and security
  contract. Read it before allowing a workflow to modify a project.

## What the extension adds

| Surface | Purpose |
| --- | --- |
| `workflow` tool | Runs only installed definitions exposed by namespace policy. Its schema is generated from the exact definitions available when the Pi session starts. |
| `workflow_draft` tool | Creates, compare-and-swap replaces, and validates inert `.flow.ts` drafts. It cannot install, expose, promote, approve, or execute them. |
| `/flow` | Lists and explains definitions; launches, inspects, controls, replays, and deletes runs; reviews and promotes drafts. |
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
- Pi `>=0.83.0` and `typebox` `1.3.7`, matching `package.json`;
- enough local space for snapshots, proposal evidence, sessions, and
  artifacts.

All execution requires the reviewed root-side installation, storage UID/GID
1000, the fixed physical broker, and fs-verity. Proposal-native execution
additionally requires helper UID/GID 2000, idmapped-mount support, and the
proposal system services. UID/GID 2000 is used only by transient collector and
publisher helpers. The checked-in policy has `productionAdmission: false`;
execution is available only in the reviewed guest or disposable-host
validation modes.

Every run is bound to the release storage policy. The runtime never enables
Btrfs quotas. When traditional qgroups are already enabled on a participating
filesystem, the privileged physical broker creates a deterministic level-1
qgroup with a 4 GiB exclusive limit, and every run snapshot inherits it. When
quotas are disabled, the run proceeds on that filesystem without a per-run
space limit. Simple-mode, rescanning, inconsistent, changed, or exceeded
qgroup authority still fails closed when quota support is present.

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

## Agent resources

Workflow agents do not load the interactive Pi home. Each agent profile owns
an explicit trusted-extension allowlist. Launch preparation builds a
credential-blind, content-addressed capsule with the selected extension
entrypoints, supported files, dependency closure, and exact model metadata.
The worker mounts that capsule read-only at `/runtime/capsule` and fails closed
instead of discovering ambient settings or packages.

The coordinator delivers only the pinned provider credential through the
authenticated private agent socket. Credentials never enter workflow SQLite,
the capsule, worker configuration, argv, environment, transcripts, or
evidence.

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

The root-side proposal boundary is built and installed through
`scripts/install-privileged-boundary.mjs`. It accepts only `guest` or
`disposable-host` admission and is intended for the isolated acceptance
environment until a separate production security review changes policy.
Installation validates the complete dependency input, installs bounded
runtime bundles without `node_modules`, enables fs-verity, writes a root-owned
attestation, and starts the two fixed system sockets.

### Model authentication and routing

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

The coordinator may resolve Pi's `auth.json`, `models.json`, and bounded
provider environment while preparing an invocation. An agent worker does not
read those files or inherit API-key environment variables. After protocol
authentication, it receives only the pinned provider credential in memory
and credential-blind model metadata from the sealed capsule. Kagi access is
coordinator-mediated.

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

A run with project-workspace authority lazily creates or reuses one physical
store on every participating Btrfs mount:

```text
<Btrfs mount root>/.pi-workflow-store/
└── runs/
    └── flow_<32 lowercase hex>/
        ├── trees/       primary Q/W/S/replay/P/C/F subvolumes
        └── auxiliary/
            └── <semantic-path hash>/
                ├── trees/
                └── receipts/
```

For example, a project below the `/home` mount uses
`/home/.pi-workflow-store`. A project on a dedicated
`/home/aussetg/Projects` mount uses
`/home/aussetg/Projects/.pi-workflow-store`. Declared auxiliary roots on
other participating mounts cause the same fixed store to be created there.

The physical broker creates each store as a root-owned, writable nested Btrfs
subvolume with mode `0711`. This placement is deliberate:

- snapshots can be created on the same filesystem without walking project
  files;
- an ancestor snapshot contains only the nested store boundary, not other
  workflow snapshots;
- workers receive only the admitted project prefix and cannot list or control
  the store; and
- callers cannot select the store path or name.

Read-only workflows can create a physical store because their agents still
need isolated project snapshots. They skip proposal verification and retire
mutable workspace authority at terminal settlement, but successful runs can
retain immutable replay checkpoints until `/flow delete RUN`. Deletion
retires that run's objects and quota authority, not the shared
`.pi-workflow-store` subvolume.

Do not modify these stores or remove them with ordinary `rm`. Their contents
include nested Btrfs subvolumes and root-owned recovery authority. Use
`/flow delete RUN` for run lifecycle management. A complete store teardown is
an administrative operation that requires all affected runs and workflow
services to be inactive.

#### Installed boundary and transient runtime

The reviewed root-side installation and active services also use paths
outside the Pi directory:

| Path | Purpose | Lifetime |
| --- | --- | --- |
| `/usr/lib/pi-workflows/` | Sealed releases and fixed native launchers. | Installation; old unreferenced releases are bounded and retired by later installations. |
| `/etc/pi-workflows/` | Sealed release attestation and launch environment. | Installation. |
| `/var/lib/pi-workflows/bindings/` | Root-owned run bindings, source receipts, cleanup intents, and terminal evidence. | Per run; retired by verified cleanup and deletion. |
| `/var/cache/pi-workflows/node/` | Release-specific Node compile cache. | Installation cache. |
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

### Awaited and background launches

`/flow run`, `/flow replay`, and `/flow fresh-run` default to `--await`.

- **Awaited** waits for `waiting`, `paused`, `completed`, `failed`, or
  `stopped`.
- **Background** (`--async`) returns after launch and posts one completion
  notification to the launching Pi session. It is available only in TUI and
  RPC modes.
- Closing or reloading Pi removes UI polling only. It does not stop
  systemd-owned runs.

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
```

`/flow open` uses the paged inspector in TUI mode. RPC, JSON, and print modes
receive a bounded protocol envelope instead.

### Human questions

`flow.ask()` durably moves a run to `waiting`:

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

Scheduled attention is projected into a project-scoped inbox:

```text
/schedule inbox
/schedule inbox --all
/schedule inbox inspect ITEM
/schedule inbox ack ITEM
/schedule inbox clear ITEM
```

Inbox disposition does not alter the underlying run or schedule evidence.
The inbox never injects a message into an LLM turn.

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

Use `/flow explain ID` for the exact schema. The three mutation built-ins
require the discoverable `builtin:coding` verification profile. Any reviewed
`user:` or trusted `project:` definition with `access: "write"` receives the
same automatic settlement authority. The two read-only built-ins discard
their private workspaces without verification.
There are no bundled measurement profiles; `builtin:optimize` requires an
exact trusted profile supplied in its input.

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
the project. Promotion refreshes `/flow` immediately, but the model tool's
union schema is session-local. Use `/reload` after changing model exposure.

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
| `flow.ask` | Suspends for a schema-validated human response. |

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

## Replay, evidence, and deletion

Same-run recovery re-executes exact admitted workflow code and consumes
settled calls from durable state. Cross-run replay is explicit:

```text
/flow replay SOURCE_RUN --checkpoint CHECKPOINT_ID
/flow replay SOURCE_RUN --checkpoint CHECKPOINT_ID --args '{"question":"revised input"}'
/flow fresh-run SOURCE_RUN
```

The source run must be completed. Use `/flow open SOURCE_RUN` to inspect
completed operation checkpoint IDs.

The selected checkpoint is the last completed operation eligible for reuse.
A branch-lane checkpoint cannot be selected by itself. Selecting a completed
structural operation binds its fork checkpoint and every terminal lane's
checkpoint, terminal key, and outcome as one closed boundary. Collected
failed lanes bind observational state;
their terminal failed call may be replayed only inside that closed join.

Every completed agent has one canonical `boundary.json`. It binds the exact
instruction and invocation, typed result, handoff, transcript, retained
activity and tool receipts, resource observations, published artifacts,
private notes, causal input index, and physical checkpoint. The durable
handoff stores this boundary hash.

Downstream agents receive each visible boundary below
`/evidence/incoming/…`. Artifact bodies are materialized under `artifacts/`;
the transcript, tools, resources, activities, notes, result, handoff, and
producer boundary remain separate from `/workspace`. The causal
`/evidence/index.json` binds every incoming boundary hash and joined
checkpoint hash. Evidence is mounted read-only and never enters proposal
projection.

Replay is exact and prefix-only. The runtime remints every source checkpoint
as target-owned Btrfs authority, imports agent attempts, handoffs, evidence,
transcripts, and artifacts, and does not launch effects inside the selected
closed prefix. Writable and read-only agent calls follow the same rule.

At the selected boundary, the host derives a fresh mutable root workspace from
the imported immutable checkpoint. Primary and auxiliary roots move together,
and SQLite records the recoverable replacement plus a `replay` graph edge.
Calls after the boundary execute fresh against that W.

Any changed input, resource binding, operation identity, causal ancestry,
artifact, checkpoint authority, or structural join inside the selected prefix
rejects the replay. It never silently executes an earlier call fresh against
a later checkpoint.

Terminal settlement retires mutable authority but retains immutable
checkpoints and their quota charge until explicit deletion:

```text
/flow delete RUN
```

Deletion requires a terminal run, inactive coordinator, no retained replay
that references the source, and exact human confirmation. It retires retained
checkpoint subvolumes and removes their run qgroups and privileged evidence.
Failed and stopped proposal runs use a separate root-owned cleanup intent.
They retire every discovered Q/W/S/R/P/C/F object, remove run qgroups, and
retain a hashed cleanup receipt for explicit deletion. Back up evidence that
matters before deleting a run or rebuilding storage. There are no
compatibility migrations for old schemas.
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
and unit gates. These gates validate replay contracts and recovery state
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
