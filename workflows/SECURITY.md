# Workflow security model

This document is the normative security contract for the workflow extension.
Implementation details are in [WORKSPACE.md](WORKSPACE.md) and
[ORCHESTRATION.md](ORCHESTRATION.md).

## Scope

The extension provides defense in depth for one trusted Linux user on one
workstation. It is not:

- a multi-user or multi-tenant service;
- a privilege boundary against the account that runs Pi;
- a boundary against root;
- a sandbox for a malicious Pi extension implementation; or
- a portable workflow engine.

The extension module itself runs with the Pi process's user authority. Review
this checkout and its pinned dependencies before loading it. The restrictions
below apply to validated workflow definitions, model workers, effects,
proposal services, schedules, and the reviewed privileged boundary.

Only the current source, release format, policies, and SQLite schemas are
supported. There are no compatibility or security updates for old storage
formats.

For private security reports, use the same private channel used for this
repository. Do not include unsanitized credentials, prompts, transcripts,
databases, snapshots, or project files. There is no public
vulnerability-response SLA.

## Production status

All checked-in privileged release, proposal, inventory, projection,
verification, settlement, live-apply, and installation records require:

```text
productionAdmission: false
```

The root installer accepts only `guest` or `disposable-host` test admission.
Kernel-lab acceptance evidence does not authorize production mutation. Any
production enablement requires a separate review and an explicit policy
change; it must not arise from an environment variable, caller argument, or
successful test alone.

Read-only workflows and user-manager schedules remain available without
granting proposal mutation authority.

## Trust and authority boundaries

- **Installed workflow source is reviewed policy.** It can select
  descriptors, control flow, resources, and proposal semantics. Invocation
  arguments are untrusted data validated against the installed schema.
- **Draft source is inert.** Validation parses and reviews it but never calls
  `run()`. Only an exact human promotion transaction installs it.
- **Model and provider output is untrusted.** Assistant prose is never
  completion, selection, settlement, or apply authority.
- **Human control belongs to the primary Pi session.** Models cannot promote
  drafts, create or change schedules, answer `flow.ask()`, delete runs, or
  enable production admission.
- **Project resources require Pi project trust.** Project workflows, drafts,
  profiles, routes, and resources are unavailable before trust.
- **SQLite is mutable semantic authority.** Filesystem bodies, sessions,
  artifacts, receipts, and Btrfs objects are accepted only through exact
  database records, canonical hashes, and physical identity.
- **Root-owned records are privileged authority.** Release attestations, run
  bindings, source receipts, terminal evidence, and cleanup receipts cannot be
  inferred from user-owned names.
- **Physical paths are derived.** Privileged callers submit an exact run ID,
  never an arbitrary path, executable, identity, unit property, mount option,
  or operation.

The model-facing `workflow` tool accepts only one exposed installed ID, exact
JSON arguments, and delivery mode. `workflow_draft` can stage or validate
source but cannot promote, expose, approve, install, or execute it.

## Unix identities and capabilities

Proposal execution uses distinct identities:

| Component | Identity and privilege |
| --- | --- |
| Pi, materializer, semantic coordinator, provider, and run databases | UID/GID 1000. Proposal coordinator has `NoNewPrivileges=yes` and empty capability masks. |
| Proposal writer | UID/GID 2000 with one admitted writable W view. |
| Persistent launch broker | Root with only the capabilities required for source registration, snapshots, custody publication, and privileged reconciliation. It does not execute workflow semantics. |
| Native physical broker | Root and the only long-lived process retaining `CAP_SYS_ADMIN`; fixed native operations only. |
| Physical workers | Installed binaries with operation-specific descriptors, argv, identities, and dropped capability sets. |

The physical socket admits UID/GID 1000 only from the exact
`pi-workflow-proposal-coordinator-<run>.service` system cgroup. Peer
credentials alone are insufficient.

There is no broad Polkit rule, unrestricted `sudo`, public root command
runner, arbitrary `systemd-run`, or caller-selected systemd property surface.

The physical broker necessarily shares the host mount namespace so reviewed
idmapped mounts are visible to PID 1 when it launches subordinate services.
That exception is isolated to the native broker. The broker's API manifest
binds exact source, executable, protocol, role, and capability hashes.

## Release and privileged admission

Complete dependency and release verification occurs before installation.
Installation:

1. validates the exact dependency and release inventory;
2. installs a root-owned content-addressed release;
3. installs no `node_modules` tree;
4. enables fs-verity on every release file;
5. writes and seals a canonical v2 attestation;
6. seals the native workers, systemd units, and launch configuration;
7. prewarms a bounded root-owned read-only Node compile cache; and
8. restarts brokers before publishing the new identity.

The native launch gate requires fs-verity for the attestation, release
manifest, and privileged runtime entry. The persistent broker validates and
caches immutable release identity at startup.

The public launch socket accepts exactly:

```text
launch-v1 flow_<32 lowercase hex>\n
```

The native gate verifies `SO_PEERCRED` UID/GID 1000, exact 48-byte framing,
and absence of trailing data. Root then validates:

- the fixed run root and exact run ID;
- the `run.sqlite` inode and small canonical run records;
- one of the four fixed proposal-native built-ins;
- source, transformed executable, definition, and invocation hashes against
  install-time authority;
- project and ancestor binding;
- test admission mode and `productionAdmission: false`; and
- the durable root-owned run binding.

Per-launch checks do not walk the dependency tree or reconstruct workflow
source through the TypeScript frontend. Full semantic validation remains in
the capless UID-1000 runtime.

## Workflow-language containment

`.flow.ts` accepts erasable TypeScript and one virtual `pi/workflows` import.
Strict typechecking and static review derive every profile, command,
workspace, network grant, resource, and human interaction before launch.

Workflow source has no ambient imports or direct process, filesystem, socket,
environment, clock, randomness, dynamic code, or workflow-launch primitive.
The reviewed control program runs in a separate memory-bounded child with:

- frozen globals;
- string and Wasm code generation disabled;
- bounded typed messages;
- a synchronous-segment watchdog; and
- host admission limits for loops, operations, branches, and effects.

Static purity and capture analysis follows local helper calls and returned
aliases. Effectful helper graphs must be finite and nonrecursive. Keyed
`parallel` and `map` form separately checked capture boundaries. Concurrent
callbacks cannot mutate captured state or share mutable authority.

Descriptors and runtime products are host-minted capabilities. Plain objects
that resemble agents, artifacts, workspaces, proposals, or launch snapshots
have no authority. Foreign, stale, revoked, malformed, or cross-run
capabilities fail closed.

## Agent execution and credentials

Each logical agent has a pinned profile, exact provider/model/thinking route,
fixed mediated tool schemas, workspace authority, and network authority. The
core visible tools are the intersection of:

1. the profile's maximum tool set;
2. admitted snapshot/proposal and mediated-network authority; and
3. the executor's fixed catalog.

The worker also loads enabled trusted user and project Pi extensions from
read-only resources. Their event handlers and registered tools are active;
fixed mediated tools win name collisions. The workflow extension and the
reserved `workflow` and `workflow_draft` tools are always excluded. Skills,
prompts, themes, and project context are not discovered.

Extension code is trusted arbitrary code, not model capability data. An
extension can broaden shell, network, and read behavior within the hardened
agent service. Extension selection is not yet an immutable per-profile
allowlist or semantic replay identity. Do not enable an extension for workers
unless its authority is acceptable for every workflow profile.

Workers run in hardened systemd services. Proposal providers receive only a
read-only semantic workspace; mutation crosses a bounded coordinator protocol
to UID-2000 writer service. Local read tools are bounded mediators.
`workspace_command` starts a separate networkless service.

The agent service retains network access for provider transport. The fixed
workflow catalog exposes only coordinator-mediated Kagi search/fetch and a
separate networkless `workspace_command`; trusted extensions can add broader
tools. This is capability containment for the fixed catalog, not a general
outbound firewall or an extension sandbox.

The coordinator forwards only a fixed set of provider environment variables.
The worker mounts the agent directory read-only and copies the selected
provider credentials from a safe owner-only `auth.json` into an in-memory
credential store. `models.json` is read-only. Credential values are
operational input: they are not semantic replay identity, artifact content,
or proposal evidence.

Run directories and transcripts are not secret stores. A model can disclose
secrets that appear in its prompt or tool results; the runtime does not
provide general secret redaction.

Agent success requires a host-committed `finish_work` receipt whose payload
matches the admitted schema. Progress, logs, and artifacts do not change
workflow branching before completion. Tool-call IDs are idempotent: exact
repeats return the committed response and conflicting repeats fail.

An effect intent without a receipt after a crash is quarantined rather than
blindly retried. Sessions, retries, clean yields, tool receipts, command
output, artifacts, memory, tasks, CPU, and wall time are bounded.

## Filesystem isolation

### Ordinary workspaces

Ordinary read-only launches use bounded storage-identity materialization and
Btrfs reflinks where required. Unsafe roots, symlink escapes, special files,
source mutation during capture, unsupported mounts, excessive trees, or
missing required reflink support abort launch.

Read-only and temporary effects receive admitted disposable views. Temporary
writes are discarded. There is no fallback to the live host project.

### Proposal workspaces

Proposal-native source capture snapshots the closest containing Btrfs
ancestor. Unchanged source is opaque snapshot content: launch does not attempt
to prove every entry safe. Authority is enforced at the boundaries where
content is exposed or changed.

Workers receive only `Q/<project-prefix>` and explicitly declared nested
subvolume grafts. They never receive the ancestor snapshot root. Every
auxiliary root has independent Q/W/P/C/F physical authority and is grafted at
one canonical semantic path.

Views use private mount propagation, exact idmap and mount inspection, and
descriptor-relative traversal. Project and auxiliary paths reject symlink
escape, magic links, unsafe names, protected Git authority, workflow-internal
state, special files, and unsupported changes.

Proposal mutation follows one host-owned transition:

1. root captures fresh read-only Q objects;
2. UID 2000 receives W through an idmapped read-write project view;
3. UID 1000 provider code sees only read-only semantic views;
4. bounded optimization effects may freeze W into host-derived read-only
   experiment checkpoints, run only the pinned evaluator, and either retain
   the measured state or restore admitted paths through the same writer;
5. every restore is followed by a fresh checkpoint whose complete Q-relative
   inventory must equal the prior accepted best authority;
6. producer handoff freezes and validates the writer before capturing P;
7. descriptor-bound Btrfs send collection and capless parsing produce the
   complete bounded Q→P changed-state inventory;
8. receiver selection publishes C and immutable F;
9. clean verification runs from a disposable derivative of F;
10. the receiver commits one current disposition; and
11. live apply changes only selected paths whose live state is Q or already F.

Experiment object IDs and storage roots are host-derived. Workflow input can
select only statically reviewed safe write prefixes and a pinned measurement
profile. It cannot select snapshot paths, restore sources, executables,
environment, identities, or systemd properties.

Each measurement must be settled exactly once and without an intervening
workflow operation. Restore staging grants the writer read-only access to one
host-created archive, restores only Q-relative changed paths within admitted
prefixes, verifies the resulting immutable inventory, and retires every
experiment object before P capture.

Any third live state remains untouched and becomes a durable conflict. Live
apply is serialized, descriptor-confined, and uses no-replace or exchange
semantics.

Persistent physical state outside the admitted primary or auxiliary prefixes
fails settlement. Inert temporary Btrfs send names are accepted only after
exact compaction proves no sibling state remains.

### Terminal cleanup

Applied, conflicted, and rejected runs write bounded root-owned terminal
evidence before snapshot deletion. Evidence binds semantic records and every
primary/auxiliary physical object. Exact intended bodies for conflicted
selected files or symlinks may be retained, with aggregate evidence capped at
64 MiB.

Cleanup verifies custody, identity, receipts, read-only state, parent
contents, and absence of children before deleting Q/W/P/C/F. It is idempotent
and restart-recoverable. Unknown or changed objects fail closed.

Terminal evidence is audit material, not a backup and not proof that selected
changes are correct.

## Proposal curation and settlement

Producer handoff is intent evidence, not selection authority. The receiver
must classify every non-protected observed change. Protected, unsupported,
absent, stale, or unaccounted state cannot be selected.

An empty handoff is a distinct claim with no intended paths. It receives no
special settlement authority: immutable Q→P inventory must contain zero
changes before curation can continue.

Projection binds exact Q, P, selection revision, policy, C, and F identities.
Verification binds immutable F, selected manifest, profile/environment
hashes, ordered gate evidence, process absence, and current receiver
acknowledgement.

Settlement commits once. A failed or stale verification cannot settle as
accepted. Live apply preserves third states and records exact per-path
outcomes. Scheduling does not introduce a second mutation or approval path.

There is no public generic candidate lifecycle: `flow.candidate()`,
`flow.metrics()`, `flow.measure()`, `flow.verify()`, `flow.accept()`,
`flow.reject()`, `flow.recordExperiment()`, and `flow.apply()` are absent.
Proposal-native measurement and settlement expose only the narrower
`measureProposal()` and `settleExperiment()` effects. There is no model-facing
apply approval tool. The dedicated receiver can commit only the host-admitted
disposition after complete curation and current clean verification.

## Persistence, replay, and control

Run and proposal databases use WAL, foreign keys, full synchronization,
bounded busy timeouts, short immediate transactions, and expected revisions.
Rows and canonical JSON that violate current cross-table invariants are
corrupt and fail closed.

systemd owns coordinator, agent, command, writer, inventory, publisher,
verification, and measurement lifetime. Services set process, memory, task,
CPU, I/O, swap, kill, and stop-time limits. Cancellation freezes or stops the
applicable cgroup and records process-absence evidence before collection.

Pause, resume, stop, stop-effect, and ask responses are durable requests.
Extension shutdown does not implicitly stop services.

Same-run recovery reuses exact admitted code and settled receipts. Cross-run
replay is explicit, causal, lane-local, and prefix-only. Replay cannot grant
new project, profile, network, workspace, or proposal authority. Proposal
producer and receiver effects never replay across runs.

Run data is integrity-checked but not encrypted or signed against the owning
Unix account. That account can read project snapshots and transcripts or
destroy user-owned evidence. Root can bypass every boundary.

## Draft and registry transactions

Draft revisions are immutable and content-addressed. Compare-and-swap head
records select the current revision. Promotion binds the exact draft,
installed preimage, static review, current policy, requested exposure, and
human challenge.

Source and `registry.json` replacement occur under a namespace lock with a
durable transaction marker. Discovery refuses an incomplete namespace. Only
an exact retry can complete an interrupted promotion.

Registry and profile roots must be regular non-symlink objects. Missing policy
is human-only. Malformed or incomplete policy never grants model exposure.
Frontend caches are content-addressed; mtimes are not authority.

## Scheduled authority

Scheduling is human/RPC authority. Models cannot create, confirm, enable,
replace, renew, unblock, or delete schedules.

Each schedule pins workflow code, arguments, resources, routes, models,
project identity, calendar, timezone, catch-up policy, safety limits, and a
finite lease. Changed standing authority is never adopted implicitly.

A timer carries only one schedule ID and fixed executable. SQLite owns
occurrence admission and preallocated run identity. Exact cgroup and
`INVOCATION_ID` checks prevent arbitrary worker invocation.

The scheduler enforces:

- no same-schedule overlap;
- at least 15 minutes between launches;
- at most four machine-global nonterminal scheduled runs;
- finite run/time leases;
- a three-launch-failure circuit breaker; and
- fail-closed global-capacity and authority checks.

Schedules do not bypass questions, proposal curation, verification,
settlement, conflict protection, or production admission. Inbox projection
does not inject content into an LLM turn or modify source evidence.

Environment-only credentials imported into a systemd user manager are visible
to other processes owned by the same account. Prefer Pi's owner-only
credential files and never place secrets in schedule arguments.

## Operational limits and non-goals

The implementation does not provide:

- protection from a malicious extension, the owning Unix account, or root;
- a general outbound-network firewall for trusted provider runtime code;
- secret redaction from prompts, transcripts, artifacts, commands, or
  provider requests;
- encrypted run storage or signatures against the local user;
- portable snapshot, process, database, sandbox, or init-system fallbacks;
- distributed execution, remote workers, consensus, or multi-tenant
  authorization;
- compatibility migrations or long-term support for old runs;
- secure deletion or backup of retained evidence; or
- proof that generated changes are correct or safe.

Hard limits reduce denial-of-service exposure but do not make model output
trusted. Important bounds include workflow source and definition counts,
operations and agent launches, concurrency, changed paths, aggregate inspected
bytes, artifacts, protocol receipts, session size, command output, systemd
resources, schedule spacing/capacity, and 64 MiB terminal evidence.

## Production-admission review

Production mutation must remain disabled until a dedicated review confirms at
least:

- exact release and fs-verity installation on the intended host;
- root custody of releases, attestations, bindings, receipts, and evidence;
- no caller-controlled privileged paths, executables, unit properties, or
  identities;
- exact launch and physical socket peer/cgroup admission;
- only reviewed physical broker roles and descriptor protocols;
- capless UID-1000 semantic coordination and isolated UID-2000 writer;
- project-prefix and auxiliary-root confinement;
- applied, conflicted, rejected, crash, restart, and partial-cleanup behavior;
- current warm/cold filesystem and million-file performance matrix;
- no disposable credentials, mounts, stores, units, or network changes left
  by acceptance; and
- an explicit reviewed policy change rather than an operational bypass.

Passing this list is necessary but not sufficient. Enabling production remains
a separate human decision.

## Incident handling

If a run behaves unexpectedly:

1. Do not edit `run.sqlite`, `proposal.sqlite`, receipts, manifests, bindings,
   or proposal objects.
2. Inspect `/flow open RUN` and `/flow status RUN`.
3. Use `/flow stop-effect RUN OPERATION` or `/flow stop RUN` when appropriate.
4. Inspect matching user and system `pi-workflow-*.service` units.
5. Preserve the complete run directory and relevant root-owned receipts before
   debugging.
6. Rotate provider or Kagi credentials if prompts, transcripts, artifacts, or
   snapshots may have exposed them.
7. Rebuild unsupported storage instead of attempting an undocumented
   migration.

If a schedule behaves unexpectedly:

1. Run `/schedule doctor`; it is read-only.
2. Pause the schedule to prevent future activation.
3. Inspect the schedule, inbox, associated run, timers, services, and journal.
4. Preserve schedule storage, run storage, inbox database, and logs.
5. Delete only through the exact challenged `/schedule delete` operation.

Before trusting a changed privileged build, repeat isolated acceptance with
real systemd and Btrfs: primary and auxiliary mutation, accepted/rejected/
conflicted disposition, live conflicts, process kills, broker restart,
partial cleanup, user-manager schedule recovery, malformed authority, release
tampering, and an exact cleanup/network-off check.
