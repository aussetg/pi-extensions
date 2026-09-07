# Workflow orchestration

This runtime executes reviewed workflow control while keeping project mutation
inside disposable Btrfs workspaces.

## Authority split

| Component | Authority |
| --- | --- |
| Workflow control worker | Evaluates reviewed workflow TypeScript. It has no privileged filesystem API. |
| Semantic coordinator | Admits calls, scopes, forks, joins, retries, and terminal state in SQLite. |
| Agent worker | Runs as UID/GID 1000 with ordinary Pi tools and full Bash inside one isolated workspace. |
| Physical broker | Performs only reviewed snapshot, mount, projection, retirement, and systemd operations. |
| Settlement runtime | Captures P, inventories Q→P, projects C and F, verifies F, and applies without overwriting conflicts. |

Root does not execute workflow TypeScript or decide semantic edits. Workflow
source cannot choose privileged paths, unit properties, identities, or
executables.

## Semantic execution

SQLite is the durable semantic authority. A workflow run contains:

- scopes and cursor-ordered operations;
- effect attempts and typed results;
- structural fork and join records;
- bounded agent handoffs and evidence metadata;
- proposal and application receipts; and
- terminal semantic and settlement state.

Filesystem and systemd notifications are wake-up edges only. Recovery always
re-reads SQLite and validates physical authority.

The run database has one incompatible format and no migration path.
`operations` owns staged effects and committed causal boundaries.
`physical_workspace_checkpoints` is the sole workspace-checkpoint authority;
scope workspaces and graph edges reference those immutable records directly.

Every agent descriptor declares only:

- `access: "read" | "write"`;
- network authority;
- a reviewed profile; and
- a typed output schema.

Workflow authors do not transport filesystem artifacts between agents. The
runtime materializes causal evidence automatically.

## Agent boundary

Each admitted agent receives:

- `/workspace`: the exact workspace for its semantic scope;
- `/evidence/current`: its instruction and writable notes;
- `/evidence/incoming`: causal predecessor evidence;
- `/evidence/index.json`: the canonical evidence index; and
- `/outputs`: bounded published non-filesystem artifacts.

Writable agents use Pi's native `read`, `bash`, `edit`, and `write` tools.
There is no writer-mediated command or mutation protocol. Node and other JIT
runtimes execute normally.

### Agent resource boundary

Static agent authority binds the profile, route, tool schemas, model snapshot,
and resource-capsule hash. A run materializes the exact capsule under
`resources/capsule_<hash>`. Scheduled templates retain the same immutable
capsules, so future occurrences do not reopen mutable extension sources.

The worker namespace exposes only:

```text
/workspace
/evidence
/outputs
/runtime/capsule
/state
/run/pi-workflow/agent.sock
```

The worker uses exact capsule entrypoints with in-memory Pi settings.
Authentication on the private socket consumes a one-shot provider credential.
OAuth rotation returns through a provider-scoped compare-and-swap request.

An agent completes only through:

```ts
finish_work({
  output: typedOutput,
  handoff: "bounded downstream orientation",
})
```

The output schema hash and complete wrapper schema hash are recorded
separately. A handoff is useful orientation, not filesystem or settlement
authority.

After the worker and all descendants have exited, the coordinator captures an
immutable checkpoint for each successful agent call. The checkpoint,
finish receipt, typed result, handoff, transcript, tool evidence, resource
evidence, and published artifacts form one agent-boundary record.

## Sequential work

Sequential agents in one scope continue the same mutable W. They do not
receive fresh workspace derivatives. Each boundary leaves an immutable
checkpoint, so later agents can inspect exact predecessor state and recovery
can rebind physical evidence.

Read-only agents inspect the scope workspace through a read-only view and
still leave a checkpoint and handoff at their durable boundary.

## Fork and join

For `a → {b, c} → d`:

1. The runtime checkpoints A as immutable Sₐ.
2. The parent W remains dormant at A.
3. B and C receive independent mutable derivatives of Sₐ.
4. Each lane leaves an immutable terminal checkpoint.
5. D resumes the dormant parent W at A.
6. Sᵦ and S𝚌 appear read-only under `/evidence/incoming`.
7. D performs the semantic merge with ordinary filesystem tools.

The host never silently text-merges branches. Nested structured concurrency
uses the same physical rule.

On coordinator restart, deterministic object identities and recorded scope
topology reconstruct the workspace graph before capture or cleanup.

## Durability and replay

Same-run recovery validates the recorded workspace generation, immutable
checkpoints, fork and join edges, handoffs, and settled calls before it
continues.

Cross-run replay requires a completed source run and one caller-selected
root-scope checkpoint. Admission resolves it to a closed successful semantic
prefix. A selected structural checkpoint also closes over its fork, child
scopes, successful lane calls, any collected terminal failed call, every
terminal lane checkpoint, and outcome-bearing join evidence. Failed and
cancelled lane checkpoints are observational and never become continuation
state. A lane checkpoint cannot be selected independently.

For every operation in that prefix, replay:

1. validates the source SQLite boundary and immutable Btrfs identities;
2. remints the source checkpoint as a target-owned immutable derivative;
3. imports artifacts, agent evidence, the completed attempt, and the handoff;
4. records source-run provenance separately from target checkpoint identity;
5. commits the source causal call without launching the effect; and
6. rejects any semantic, resource, ancestry, or join drift.

At the selected boundary, the workspace replacement state machine snapshots a
fresh mutable derivative, exchanges it into root W, records a `replay` edge,
and retires displaced W. Primary and auxiliary roots move as one verified root
set. Recovery can resume before or after the physical exchange and SQLite
cutover.

Calls after the selected boundary execute fresh against the derived W.
Physical checkpoint receipts are reminted for the target run and excluded
from logical result hashing; typed output and call identity remain exact.

Terminal settlement retires mutable authority but retains immutable
checkpoints and their qgroup charge. They remain source-run authority until
explicit deletion. A source run cannot be deleted while another retained run
names it in `replay.json`.

## Optimization

Measurement and experiment effects use immutable workspace checkpoints.
Rejected experiments restore admitted paths from the accepted checkpoint into
the same W. They no longer route commands through a dedicated writer service.
Verification captures an immutable post-restore checkpoint and compares its
Q-relative state hash with the selected reference.

## Automatic settlement

Settlement is runtime-owned and runs before semantic completion:

1. stop all semantic workers;
2. recover and validate the workspace graph;
3. capture final immutable P from root W;
4. inventory exact Q→P state;
5. select every non-protected change with the fixed host policy;
6. project C and immutable F;
7. verify clean F and process absence;
8. commit atomic settlement;
9. apply conflict-safely to the live project; and
10. retire mutable and temporary physical objects.

Built-in workflows do not create proposal receiver agents, call
`changes_finalize`, or commit dispositions. Semantic workflow output remains
separate from the durable application result.

An empty proposal is accepted only when immutable Q and P inventory is empty.

## Built-ins

- `execute-plan`: bounded planning, sequential execution, and replanning.
- `goal`: bounded worker/reviewer correction loops.
- `optimize`: measured checkpoint experiments with exact restoration.
- `research`: bounded parallel research followed by synthesis.
- `package-audit`: bounded package lanes followed by synthesis.

The retained `coding` source is disabled and is not discovered or callable.
All enabled built-ins use the same workspace, checkpoint, handoff, evidence,
and automatic settlement rules.

## Admission

The release remains:

```text
productionAdmission: false
testAdmission: disposable-host
```

Disposable-host validation does not grant production admission.
