# Filesystem-native agent workflows

## Status

This document defines the replacement workflow architecture.

There is **no backward-compatibility requirement**. This is a research
project. Prefer a clean rebuild over migrations, adapters, aliases, dual
execution paths, or preservation of old run formats.

Old databases, runs, proposal transitions, writer protocols, artifact
manifests, and workflow source contracts may become unreadable. Delete
superseded code rather than retaining it behind compatibility branches.

`productionAdmission` remains `false`. Disposable-host acceptance does not
enable production mutation.

## Goal

Make the filesystem the durable medium between coding agents.

Each semantic scope owns one mutable Btrfs workspace. An agent receives that
workspace with normal Pi filesystem tools and Bash, transforms it freely,
then leaves:

1. an immutable filesystem checkpoint;
2. a concise handoff message;
3. its exact instruction, typed result, transcript, tool, resource, and
   artifact evidence.

Sequential agents continue in the same mutable workspace. Parallel branches
receive writable derivatives of one immutable fork checkpoint. A joining
agent resumes the untouched parent workspace and receives every branch
checkpoint as a read-only mounted filesystem.

Workflow authors describe semantic control flow only. They do not manually
transport artifacts, invoke proposal handoff tools, or write a receiver
curation phase. The runtime checkpoints, presents evidence, and settles the
final proposal automatically.

The desired abstraction is:

> A sequential workflow owns one durable mutable filesystem. Each agent
> transforms it and leaves an immutable checkpoint plus a concise handoff.
> Parallelism forks filesystems. Joins mount branch filesystems as evidence.
> Successful workflow completion submits the final filesystem for automatic
> settlement.

## Task

Replace the writer-mediated, artifact-mediated, receiver-authored proposal
model with a filesystem-native workspace graph.

The work includes:

- give agent workers direct read-write access to their isolated workspace;
- expose normal Pi `read`, `write`, `edit`, and `bash` tools with normal JIT;
- capture an immutable Btrfs checkpoint after every completed agent turn;
- persist a universal handoff with every completed turn;
- materialize instructions and evidence as files available after context
  compaction;
- derive one workspace per parallel branch;
- mount completed branch workspaces read-only into joining agents;
- bind workspace checkpoints to durable semantic calls and structural joins;
- replay or resume from exact filesystem checkpoints;
- move proposal curation and settlement out of authored workflow source;
- simplify built-in workflows to contain only their real semantic logic;
- replace optimization archive rollback with checkpoint replacement;
- delete the writer, mutation ledger, manual artifact transport, and
  producer/receiver choreography;
- rebuild storage schemas and documentation around the new model; and
- prove the model through clean disposable-host acceptance.

## Proposal

### 1. Sequential workspace lineage

Root captures immutable source Q and derives one mutable root workspace W.

```text
Q ──derive──▶ W
               │
          Agent A works
               │
          checkpoint Sₐ
               │
          Agent B continues in the same W
               │
          checkpoint Sᵦ
               │
          Agent C continues in the same W
               │
          final immutable P
```

Normal sequential execution does not derive another mutable workspace at
each boundary. It snapshots W read-only and continues using W.

Before checkpoint capture:

1. the agent has committed `finish_work`;
2. the agent service has exited;
3. every descendant process is gone;
4. the systemd cgroup is inactive and empty;
5. the mounted workspace still matches its host-derived authority; and
6. primary and auxiliary roots are at one coherent boundary.

The checkpoint is then linked atomically to the completed semantic call.

A failed turn may receive a retained failure checkpoint for observability,
but that checkpoint does not become the continuation implicitly. Retry policy
must explicitly resume partial W or restore the pre-turn checkpoint.

### 2. Parallel workspace lineage

For:

```text
a → b
a → c

[b, c] → d
```

the physical execution is:

```text
                    immutable Sₐ
                         │
             ┌───────────┴───────────┐
             │                       │
       derive Wᵦ from Sₐ       derive W𝚌 from Sₐ
             │                       │
          Agent B                 Agent C
             │                       │
       immutable Sᵦ            immutable S𝚌
       handoff B                handoff C
             └───────────┬───────────┘
                         │
             parent W is still at A
                         │
                       Agent D
             with Sᵦ and S𝚌 mounted RO
```

The parent W remains dormant while its child lanes execute. D resumes that
same parent W; deriving a new W for D is unnecessary during normal execution.

Every branch receives its own writable workspace. Sibling branches never
share writable filesystem authority.

The joining agent performs the semantic merge. The host does not silently
text-merge branch changes. D can inspect, compare, copy, combine, rewrite, or
reject branch work with ordinary tools.

New mutable derivatives are required for:

- parallel and map branches;
- speculative execution;
- clean retry from an earlier checkpoint;
- optimization rollback or branch selection;
- disposable evaluators and verification;
- explicit restoration; and
- replay from a historical boundary.

They are not required for ordinary sequential handoff.

### 3. Agent filesystem contract

An agent receives a namespace shaped like:

```text
/workspace/                                  current workspace

/evidence/current/instruction.md             exact current instruction
/evidence/current/invocation.json            route and operation identity
/evidence/current/notes/                     writable agent evidence

/evidence/incoming/a/workspace/              immutable workspace Sₐ
/evidence/incoming/a/instruction.md
/evidence/incoming/a/handoff.md
/evidence/incoming/a/result.json
/evidence/incoming/a/artifacts/

/evidence/incoming/b/workspace/              immutable workspace Sᵦ
/evidence/incoming/c/workspace/              immutable workspace S𝚌
/evidence/index.json                         canonical causal index
```

`/workspace` is read-write for a mutating agent. Incoming workspace mounts are
read-only and bind exact checkpoint authority.

The runtime writes the current instruction to the evidence filesystem before
the worker starts. After context compaction, the agent can recover its exact
task by reading `/evidence/current/instruction.md`.

Evidence content is not injected into the prompt. The prompt describes the
filesystem contract and relevant mount names. Agents inspect evidence lazily,
which saves tokens and lets them revisit complete prior work when summaries
are insufficient.

Evidence is a separate plane from the proposed project. It never enters P,
C, F, or live application.

### 4. Universal handoff

`producer_handoff` is replaced by a universal terminal handoff attached to
`finish_work`:

```text
finish_work({
  output: <typed task result>,
  handoff: "Concise orientation for downstream agents"
})
```

The exact public encoding may differ, but the semantics are fixed:

- `output` drives workflow control;
- `handoff` is bounded text for the next agent;
- the runtime writes both to the evidence filesystem;
- the handoff may reference paths in the checkpoint or evidence tree;
- the handoff carries no filesystem or settlement authority; and
- the immutable checkpoint is the authoritative result.

An agent should use the handoff to explain decisions, important paths,
remaining questions, and suggested next actions. It should not duplicate
large file contents already present in the mounted filesystem.

### 5. Direct agent workspace authority

Remove the UID-2000 proposal writer from the coding path. A coding worker gets
one exact project-confined read-write idmapped view as UID/GID 1000.

The coding worker has:

- standard Pi filesystem tools;
- full Bash;
- normal Node/V8 JIT;
- the current project workspace;
- read-only incoming evidence mounts;
- a private writable evidence area;
- pinned provider, model, profile, tools, and trusted extensions; and
- bounded CPU, memory, processes, output, time, and storage.

The coding worker does not have:

- the live project;
- writable Q or immutable checkpoints;
- ancestor siblings outside the project prefix;
- host home directories or filesystem credentials;
- user D-Bus, systemd control, or privileged sockets;
- capabilities or privilege escalation;
- mount or namespace creation; or
- unrestricted Btrfs control operations.

The sandbox belongs at the process and mount boundary, not at every file
operation.

Git authority must be separated from semantic proposal state. `.git` should
be read-only or use private disposable index metadata. Ordinary inspection
must not refresh Q→P state. Temporary homes, caches, and compiler state must
live outside `/workspace` unless they are intentional project output.

Provider credentials enter through a provider-specific in-memory snapshot.
The worker receives a selective read-only extension resource capsule rather
than all of `~/.pi`.

### 6. Durable workspace graph

Reuse the existing semantic scopes and structured joins, but replace dormant
candidate-era workspace persistence with physical checkpoint authority.

The rebuilt schema should express, at minimum:

```text
scope_workspaces
  scope ID
  active mutable root set
  fork checkpoint
  current checkpoint
  lifecycle state

workspace_checkpoints
  checkpoint ID
  owning scope and operation
  parent checkpoint
  immutable root-set identity
  handoff and evidence hashes
  creation time

workspace_checkpoint_roots
  checkpoint ID
  semantic root
  object ID
  Btrfs physical authority
  immutable receipt

workspace_edges
  source checkpoint
  destination scope/checkpoint
  sequential, fork, join-evidence, restore, or replay relation

agent_handoffs
  operation and checkpoint
  instruction hash
  result hash
  handoff hash
  evidence index hash
```

Each scope has one active mutable workspace. The operation's scope determines
which workspace an agent receives.

At a structured fork, the runtime:

1. checkpoints the parent;
2. creates one child scope workspace per lane;
3. binds every child to the same fork checkpoint; and
4. leaves the parent workspace dormant.

At a structured join, the runtime:

1. requires every lane to be terminal;
2. binds each lane's terminal checkpoint;
3. resumes the unchanged parent workspace; and
4. records the lane checkpoints as incoming evidence for the parent scope.

The old candidate workspace, workspace epoch, per-path mutation, mutation
head, and lane-binding schemas are not compatibility targets.

### 7. Replay and recovery

Filesystem replay means restarting semantic execution from an exact completed
checkpoint. It does not claim deterministic reproduction of provider tokens.

Every checkpoint binds:

- its parent and causal scope;
- exact primary and auxiliary Btrfs identities;
- the agent instruction and route;
- typed output and handoff;
- transcript and tool evidence;
- resource observations; and
- a canonical evidence index.

To replay after Sₙ, the host derives a fresh mutable workspace from Sₙ and
starts the next admitted semantic operation.

Recovery never infers authority from filenames or model prose. It validates
SQLite authority, root-owned receipts, Btrfs identity, mount state, and
process absence before continuing.

### 8. Automatic proposal settlement

Authored workflows do not contain a proposal receiver or curation call.

After the semantic control program returns successfully, the runtime:

1. proves all coding workers and descendants absent;
2. captures final immutable P from the active root workspace;
3. inventories the exact Q→P change set;
4. settles an exact empty inventory as a no-op;
5. performs the fixed runtime-owned curation/review policy for a
   change-bearing proposal;
6. projects the selected safe project state into C;
7. verifies a disposable derivative and captures immutable F;
8. applies F with conflict preservation; and
9. retires transient workspace authority after durable terminal evidence.

Curation remains useful as a semantic settlement review, but it is not an
evidence transport mechanism and is not authored in every workflow. A
standard settlement reviewer, when required by policy, is launched
automatically and receives Q, P, checkpoints, handoffs, and evidence as
read-only filesystems.

The workflow's semantic output and proposal settlement result are durable
separate records. A proposal-native run is not terminal until automatic
settlement is terminal.

The Q/P/C/F boundary remains important:

- Q is immutable accepted source;
- P is the immutable final workspace proposal;
- C is a sanitized curated projection;
- F is the immutable verified projection used for live application.

W and internal checkpoints are never accepted source.

### 9. Optimization

Optimization uses the same checkpoint graph.

For each experiment:

1. record the accepted checkpoint;
2. let the experiment agent modify its workspace freely;
3. capture and measure an immutable experiment checkpoint;
4. retain it as the new accepted checkpoint when policy accepts it; or
5. replace the mutable workspace with a writable derivative of the previous
   accepted checkpoint when policy rejects it.

Archive creation, UID-2000 ACL staging, writer-mediated restore commands, and
path-by-path rollback are removed. Post-restore physical identity and
inventory still fail closed.

### 10. Cleanup and retention

Cleanup understands the workspace graph. It retires:

- branch mutable workspaces;
- intermediate checkpoints after their retention purpose ends;
- replay and restore derivatives;
- experiment checkpoints;
- evidence mount views;
- final W/P/C/F objects according to terminal policy; and
- every run-specific process and mount.

Before physical snapshots disappear, the runtime preserves bounded terminal
records sufficient to explain:

- causal workspace lineage;
- agent instructions, outputs, and handoffs;
- checkpoint and inventory hashes;
- selected final paths;
- verification;
- conflict or rejection outcomes; and
- cleanup authority.

Unknown, foreign, child-bearing, or changed physical objects fail closed.

## Code to remove or rebuild

Do not build the workspace graph on top of the old writer and curation
systems. Replace the boundary and delete the superseded implementation.

### Agents

Delete or substantially replace:

- `src/agents/writer-supervisor-entry.js`
- `src/agents/host-mediator.ts`
- `src/agents/mediation.ts`
- `src/agents/workspace-read-tools.ts`
- `src/agents/sdk-semantic-tool-descriptors.ts`
- most of `src/agents/sdk-semantic-tools.ts`
- `src/agents/proposal-curation-tools.ts`
- `src/agents/proposal-verification-tools.ts`
- proposal-specific rigid tool policy

Retain and simplify worker launch, provider routing, sessions, telemetry,
terminal handoff, and trusted extension loading.

### Proposal lifecycle

Delete or rebuild much smaller:

- `src/proposals/coding-lifecycle.ts`
- `src/proposals/coding-physical.ts`
- `src/proposals/curation.ts`
- `src/proposals/curation-contract.ts`
- most of `src/proposals/handoff-contract.ts`
- most of `src/proposals/handoff-state-machine.ts`
- receiver-specific handoff and verification state
- producer/receiver message delivery and clarification
- writer-based experiment restore

Retain the irreducible physical boundary: source identity, inventory,
protected-state validation, projection, verification, conflict-preserving
apply, recovery, and cleanup.

### Artifacts

Remove manual artifact transport as a continuity requirement:

- `src/artifacts/agent-inputs.ts`
- most or all of `src/artifacts/manifest.ts`
- attachable-product complexity used only for agent-to-agent transport
- artifact-centric replay superseded by workspace checkpoints

Keep a small content-addressed store for published artifacts, bounded logs,
transcripts, non-filesystem outputs, and terminal evidence.

### Writer and native services

Delete:

- `src/systemd/proposal-writer.ts`
- `src/systemd/proposal-writer-native.ts`
- `src/systemd/proposal-writer-lifecycle.ts`
- `native/workflow-writer-launcher.c`
- writer manifests, release entries, source audits, and broker role

Extend the reviewed idmapped-view and systemd launch contracts with one exact
UID-1000 read-write agent workspace role.

### Runtime, persistence, API, and UI

Remove:

- `workspace: "snapshot" | "proposal"` as the old lifecycle distinction;
- explicit artifact arguments used only for handoff;
- producer and receiver special cases;
- producer handoff and receiver disposition requirements;
- candidate workspace/mutation persistence;
- curation message, selection, clarification, and acknowledgement tables;
- UI that presents authored curation as workflow work.

Add:

- scope workspace resolution;
- agent-boundary checkpoint hooks;
- fork and join workspace hooks;
- evidence mount planning;
- universal handoff persistence;
- automatic terminal settlement; and
- workspace graph inspection in the UI.

### Built-in workflows

Remove explicit proposal finalizers and receivers where they only transport
evidence or settle the proposal.

- `coding` becomes one coding agent plus automatic settlement.
- `execute-plan` retains planning, bounded implementation, and genuine
  replanning.
- `goal` retains bounded handoffs, review, and correction where they add
  semantic value.
- `optimize` retains measurement policy and uses physical checkpoints.
- `research` and `package-audit` use branch filesystem evidence instead of
  manually threading artifact products.

Structured values remain useful for control decisions. They are no longer
the only way downstream agents can inspect upstream work.

## What remains

The rebuild preserves the strongest existing parts:

- run-ID-only privileged launch;
- root-derived source and Btrfs authority;
- project-prefix and auxiliary-root confinement;
- SQLite as durable semantic authority;
- event-driven systemd and database recovery;
- structured scopes, lanes, and deterministic joins;
- pinned providers, models, profiles, and trusted extensions;
- bounded worker resources and evidence;
- no-file-data inventory collection;
- protected-state validation;
- descriptor-safe projection;
- verification from disposable derivatives;
- conflict-preserving live apply;
- root-owned terminal cleanup; and
- `productionAdmission: false`.

## Acceptance criteria

The replacement is complete only when all of the following are host-proven:

1. A sequential agent sees the exact W left by its predecessor.
2. Every completed agent has an immutable checkpoint and handoff bound to its
   durable call.
3. An agent can reread its original instruction after context compaction.
4. Parallel branches start from one exact fork checkpoint and cannot observe
   or mutate sibling work.
5. A joining agent resumes the parent workspace at the fork state and sees
   every branch workspace as a read-only evidence mount.
6. Handoff messages are concise indexes; branch filesystems remain the
   evidence authority.
7. Coding workers have normal Bash, normal Node JIT, and standard Pi editing
   behavior.
8. Coding workers cannot access the live project, host home, credential
   files, privileged sockets, ancestor siblings, or immutable checkpoint
   storage.
9. Git inspection and no-op work do not mutate semantic W.
10. Same-run recovery resumes exact W and checkpoint authority after
    coordinator or worker failure.
11. Replay derives a fresh workspace from the selected immutable checkpoint.
12. Auxiliary roots fork, checkpoint, mount, restore, project, and clean up
    with independent physical authority.
13. Successful workflow completion triggers settlement without an authored
    receiver step.
14. Empty Q→P settles only when immutable inventory is exactly empty.
15. Change-bearing P is curated, projected, verified, and applied without
    overwriting third-party live changes.
16. Rejected optimization experiments restore the exact accepted checkpoint
    without archive or writer machinery.
17. Terminal cleanup leaves no run-specific processes, mounts, or mutable
    subvolumes.
18. Trusted extensions load from a sealed resource capsule without installed
    release `node_modules`.
19. Provider credentials remain owner-controlled and enter workers only
    through the reviewed in-memory path.
20. Installed release manifests and fs-verity evidence bind the new runtime,
    native workers, virtual modules, and policies.
21. `productionAdmission` remains `false`.

## Non-goals

- Compatibility with old workflow runs, databases, drafts, or release
  manifests.
- Migration of writer journals, candidate state, curation records, or
  artifact manifests.
- Compatibility aliases for removed workflow APIs or tools.
- Generic distributed workers, remote filesystems, consensus, or
  multi-tenant isolation.
- Deterministic reproduction of model tokens.
- Automatic host textual merging of parallel branches.
- Weakening final inventory, projection, verification, conflict, recovery,
  cleanup, packaging, or admission checks.

## Handoff

The next implementation agent should treat this as a rebuild, not an
incremental compatibility project.

Start from these facts:

- Q/W/P/C/F capture, project-prefix confinement, auxiliary-root lineages,
  inventory, projection, verification, apply, and cleanup already exist and
  are worth preserving.
- The semantic engine already has durable scopes and structured joins.
- `scope_calls` and effect settlements already have a dormant
  `post_workspace_checkpoint_id` seam.
- Existing checkpoint persistence is coupled to retired candidate workspaces
  and writer mutation heads; replace its invariants rather than reviving the
  generic candidate runtime.
- The writer, producer handoff, explicit receiver, and artifact input bundle
  are superseded.
- The current writer-side JIT and Git-index failures are symptoms of the old
  design. Do not patch them into permanence.
- The sealed extension-loader build invariant still needs a fail-closed
  realpath-safe build probe in the successor.
- The obsolete test suite remains deleted. Validate through typechecks,
  source audits, sealed build probes, focused integration programs, and
  disposable-host acceptance.

Recommended execution order:

1. Define the new workspace graph, checkpoint, handoff, and evidence
   contracts.
2. Rebuild the SQLite schema without migration code.
3. Implement one direct read-write sequential agent workspace.
4. Bind an immutable post-agent checkpoint atomically to each successful
   call.
5. Add the evidence namespace and universal handoff.
6. Implement structured fork, lane workspace, terminal checkpoint, and join
   evidence mounts.
7. Move final proposal capture and settlement outside authored workflow
   source.
8. Simplify the built-ins and remove manual artifact threading.
9. Convert optimization restore to checkpoint replacement.
10. Delete the complete writer, candidate mutation, explicit curation, and
    obsolete artifact transport stacks.
11. Rebuild release manifests, native policy, source audit, documentation,
    and UI around the new model.
12. Install only after sequential build validation and run the full
    disposable-host acceptance matrix.

Do not preserve both architectures. The desired end state is smaller, direct,
and physically legible: mutable scope workspaces, immutable checkpoints,
mounted filesystem evidence, concise handoffs, and automatic settlement.
