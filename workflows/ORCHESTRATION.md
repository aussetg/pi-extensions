# Workflow orchestration

This runtime executes reviewed workflow control while keeping project mutation
inside disposable Btrfs workspaces.

**Current private execution:** one unprivileged semantic coordinator drives
independent SDK processes in separately held scope workspaces. Structured lanes
can overlap; each SDK has its own namespace, state, protocol mailbox and cgroup.
Root holds physical custody, not execution SQLite or provider credentials.
Joins return to the unchanged parent and expose immutable branch evidence.
Reviewed commands, evaluator samples and measurement parsers run as separate
native jobs with their own state, outputs, cgroups and whole-group drain.
Command streams and normalized measurement evidence become causal agent inputs.
The private owner keeps the baseline/best cursor and performs exact rejected
experiment rollback; authored control never supplies physical restore authority.
The held owner now connects final verification, atomic acceptance,
conflict-checked application and immutable retirement. See
[private settlement](tests/lab/PRIVATE-SETTLEMENT.md),
[private concurrent scopes](tests/lab/PRIVATE-CONCURRENT-SCOPES.md) and
[private commands and optimization](tests/lab/PRIVATE-COMMANDS-OPTIMIZATION.md).

## Evidence handoff is not final settlement

There is **no intermediate evidence-curation agent and no separate final
proposal receiver agent**. A *receiving worker* means the actual downstream
worker doing the next task, not an extra agent inserted by the runtime.

1. **Worker → downstream worker — connected.** The runtime supplies validated,
   indexed handoffs, full read-only causal filesystem snapshots including
   unpublished files, and committed command/measurement evidence. The
   downstream worker chooses useful content with its normal tools.
2. **Branches → parent after join — connected.** The runtime exposes terminal
   branch snapshots and committed predecessor evidence. Parent W resumes
   unchanged. The downstream worker explicitly incorporates any chosen work.
3. **Final root W → live project — connected in the private owner.** Workers have already
   chosen what to leave in root W. Final-root capture, complete Q→P inventory,
   fixed non-protected selection and clean C/F construction are connected.
   The entire F tree is checked against that selection. Admitted tests and
   diagnostics run in fresh F derivatives. Fresh process-absence and custody
   checks precede atomic acceptance, conflict-checked application and immutable
   retirement. Host selection enforces policy, not semantic relevance.

Evidence is available through indexed files and advertised mounts; the runtime
does not insert every file into the model prompt. Visibility follows causal
ancestry and resource bounds, not a curator's relevance ranking. Unjoined
siblings remain invisible. Validating a handoff proves its identity and
integrity, not that its recommendations are correct or its contents exhaustive.

For example, a branch may leave `src/fix.ts` and `debug.log`. After join, the
downstream writer can read both and copy only the fix into parent W. The log
remains available as evidence but is not part of the final proposal. Conversely,
a non-protected log left **in root W** is a proposal change: final host selection
does not infer that it was unwanted. Workers must keep such scratch output out
of root W or remove it before finishing.

The removed design inserted a curator to choose evidence or required a separate
LLM proposal-receiver approval. Neither is part of this contract. Historical
lab curation/receiver-acknowledgement experiments establish mechanisms, not a
requirement to restore those agents. A worker's `finish_work` receipt, evidence
validation or experiment acceptance is not final proposal acceptance.

## Authority split

| Component | Authority |
| --- | --- |
| Workflow control worker | Evaluates reviewed workflow TypeScript. It has no privileged filesystem API. |
| Semantic coordinator | Admits calls, scopes, forks, joins, retries, and terminal state in SQLite. |
| Private agent worker | Runs as isolated UID/GID 2000 with empty capabilities and admitted SDK tools inside the owner-issued namespace. |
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

Filesystem and systemd notifications are wake-up edges only. SQLite records
semantic progress; it cannot reconstruct private physical permission.
Interrupted private execution waits for `/flow reconcile`, never an automatic
relaunch. The privileged `reconcile-v1` request records `reconcile.json` in the
run's intake and starts a fresh run-ID owner. That owner publishes an already
committed root result, finishes a settlement from its committed bundle, or,
only on that request, seals scratch and commits `failed` with
`interrupted-private-execution`. It never executes another semantic operation.
A failed or killed owner publishes no terminal record, so that one
conclusion stays the run's only immutable outcome.

A private run's public `run.sqlite` is never written after materialization.
Its status lives in root's presentation record, and the run catalog applies that
overlay for every reader. Public control requests never reach the private
database, so stop goes through systemd: SIGTERM to the owner becomes the answer
to control's `stop-wait`, and control processes an ordinary stop request before
aborting its engine. At the end, control also reports a bounded per-agent
summary built from its database. Root validates its shape and publishes it as
presentation data, never as authority. A worker group that does not drain
within 30 seconds of SIGKILL makes the owner publish `wedged.json`; the overlay
then shows `private-run-wedged` with the stuck pids. The unit's stop timeout,
not the owner, ends such a run.

The semantic engine commits a completion intent before its final physical hook.
It binds the original run authority, root terminal key and exact returned JSON,
including `false`, `0`, `null` and an empty string. No unfinished operation,
attempt, child scope or worklist may cross this boundary. New operations and
worklists are fenced afterward. A fresh semantic owner resumes the hook from
that record, without reevaluating authored control or requiring effect executors.
Hook failure retains the pending prefix instead of marking the root failed.
Cancellation and explicit human controls still prevent normal completion.
This record is semantic data, never an acceptance or physical custody token.

SDK execution has no supervisor pause or infrastructure retry loop. The SDK
gets one bounded reminder when it omits `finish_work`; another receiptless
return is a non-retryable agent-protocol failure. Provider/infrastructure
failure is also a failed effect, not a promise to resume the same SDK session.
Human controls and semantic admission limits retain their separate workflow
pause behavior.

The older proposal-verification composition has no held process groups from
which to establish absence. It now refuses this prerequisite rather than
manufacturing empty PID lists from successful receipts. The connected private
owner still requires its actual whole-group drain. This refusal does not add
recovery or isolation to the older route.

The run database has one incompatible format and no migration path.
`operations` owns staged effects and committed causal boundaries.
The retained non-private path uses `physical_workspace_checkpoints`. Private
execution instead binds semantic evidence to captures selected by the still-held
scope owner; those associations cannot authorize physical reconstruction.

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
- `/inputs/current`: its instruction and invocation;
- `/evidence/current/notes`: writable notes;
- `/inputs/incoming`: causal predecessor evidence and immutable workspaces;
- `/inputs/effects`: committed command and measurement evidence;
- `/inputs/index.json`: the canonical evidence index; and
- `/outputs`: bounded published non-filesystem artifacts.

Writable agents use Pi's native `read`, `bash`, `edit`, and `write` tools.
There is no writer-mediated command or mutation protocol. Node and other JIT
runtimes execute normally.

### Agent resource boundary

Static agent authority binds the profile, route, tool schemas, model snapshot,
and resource-capsule hash. A run materializes the exact capsule under
`resources/capsule_<hash>`. Scheduled templates retain the same immutable
capsules, so future occurrences do not reopen mutable extension sources.

The private worker's fixed views include:

```text
/workspace
/inputs
/evidence
/outputs
/runtime/capsule
/state
```

The worker uses exact capsule entrypoints with in-memory Pi settings and
credential-free model dispatch. Private protocol mailboxes carry only issued
tool/event requests and bounded host-service messages. Provider authentication
and refresh stay outside the worker; there is no worker credential handshake.

`private-scoped-sdk-entry.ts` connects the SDK to the private owner. Its
inference and tool protocol are required inputs. The old systemd SDK launcher
and restart supervisor are removed. The ordinary coordinator refuses runs that
read the project, including every run with agents.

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

The private owner must end the issued worker epoch before capturing Sₙ. Agent
evidence binds that capture to the exact run, operation, attempt and execution.
It is not a row in the ordinary physical-checkpoint table. The finish receipt,
typed result, handoff, transcript, tool evidence, resource evidence and
published artifacts form the agent-boundary record. Outputs remain owned by
the private lifecycle, including after failure.

## Sequential work

Sequential agents in one scope continue the same W, unless an explicit
experiment rollback replaces it. Earlier edits remain without any selection
or copying step. Each agent boundary also leaves an immutable checkpoint, so
later agents can inspect exact predecessor state.

Read-only agents inspect the scope workspace through a read-only view and
still leave a checkpoint and handoff at their durable boundary.

## Fork and join

For `a → {b, c} → d`:

1. The runtime checkpoints A as immutable Sₐ.
2. The parent W remains dormant at A.
3. B and C receive independent mutable derivatives of Sₐ.
4. Each lane leaves an immutable terminal checkpoint.
5. D resumes the dormant parent W at A.
6. Sᵦ and S𝚌 appear read-only under `/inputs/incoming`.
7. If D is a writer, it incorporates any chosen work with ordinary filesystem
   tools. A read-only D can inspect and synthesize without modifying parent W.

The host never silently text-merges branches. Nested structured concurrency
uses the same physical rule.

The current private owner holds this graph for one execution lifetime.
Interrupted execution retains evidence but does not reconstruct permission
from recorded identities or restart workers.

## Durability and replay

Private recovery never restarts agents or rebuilds an execution cursor.
Before acceptance, the drained owner commits the authored result, original
Q→P selection, exact F, verification and complete retention inventory.
Canonical run-ID startup validates that bundle, original input and release,
current physical identities, quota membership and process absence under the
original intake/identity and shared settlement leases. It resumes the exact
pending acceptance/application/retirement phase, without snapshot or quota
creation and without opening worker-modified SQLite.
A committed application is historical: later editor changes are not permission
to publish it again. Incomplete stages and third states become retained conflicts.
One-way retirement and scratch sealing can finish their interrupted intent/
completion protocols. A separately committed semantic result lets read-only
runs finish scratch sealing without reopening W.
The final completion marker commits exact terminal delivery with its original
timestamp. Older journals, missing committed results/bundles, corrupt evidence,
foreign lineage, live issued identities and changed public terminals refuse.
SDK work interrupted before a saved authored result is concluded as interrupted
by `/flow reconcile`, never resumed.
Completed calls are not authority to acquire another worker epoch.

There is no cross-run checkpoint replay: private capture associations are
retained privately, and ordinary runs keep no workspace graph. `/flow fresh-run`
starts a new run from the source run's input.

Terminal settlement retires mutable authority but retains immutable
checkpoints and their qgroup charge. There is no run deletion; retained
evidence and interrupted quarantines remain untouched.

The connected private writer path uses one root-held settlement journal with
one lane per project root, taken at the start of settlement. Executing and
accepted rows block overlapping (equal, nested or ancestor) roots only. Any exit
before acceptance leaves an `abandoned` row; a writer that finds an executing
row whose owner lease is free abandons it. An accepted row keeps its lane until
recovery finishes application. Applied, rejected, conflicted, abandoned and
retired rows are evidence; per-project accepted predecessor chains stay
separate. Older partitioned journals, legacy source receipts and pre-lane
journals refuse new writer admission rather than inheriting recovery authority.

## Optimization

Private measurement holds an immutable candidate until experiment disposition.
Fresh evaluator samples and a separate parser produce bounded evidence.
Rejection replaces root W with a fresh derivative of the still-held best tree,
restoring deleted files and removing rejected additions. The old W remains
retained. Experiment acceptance selects the best state for further work; it
does not accept a final proposal or authorize live application.

## Automatic settlement

**Connected in private execution; production admission remains unvalidated.** The retained
non-agent proposal path implements automatic settlement, but its services are
not adapters for private candidate receipts. The private path now uses the
actual final root W held by its owner, including any rollback replacement,
not the first capture, last branch capture or a worker-supplied checkpoint.

After successful authored execution, the runtime:

1. stop all semantic workers;
2. validate the still-held, fully joined workspace graph;
3. capture final immutable P from root W;
4. inventory exact Q→P state;
5. select every non-protected change **in that root proposal** with the fixed
   host policy, not select files from incoming evidence mounts;
6. project C and immutable F;
7. verify clean F and process absence;
8. commit atomic settlement;
9. apply conflict-safely to the live project; and
10. retire mutation authority by sealing all held objects read-only, retaining
    their complete causal evidence.

Steps 1–10 are connected. The inventory is the complete comparison of the held
immutable Q and P trees, each walked once by one native process, so descendants
of a renamed directory are always present. Admitted ignored paths are neither
compared nor selected (see [baseline import](WORKSPACE.md#baseline-import-and-ignored-paths)).
A separate capability-empty publisher edits fresh C, derived from Q. The owner drains it,
clean-imports F and checks the whole result. Each admitted test/diagnostic check
then gets a fresh writable F derivative, no P view or host services, bounded
output, and observed whole-process-tree drain. F is rechecked before and after
each check; verification writes stay outside F. Nonzero exits fail a check;
timeouts, output limits and kernel resource exhaustion are errors.

Inference closes before final preparation. The owner freshly checks the leased
parent cgroup and issued identity, then binds accepted F, evidence, authored
outcome and predecessor lineage in one root-private transaction. Publication
preflights all selected live paths as exact Q, exact F or a preserved conflict.
Retirement keeps complete immutable filesystem evidence. See
[private final candidates](tests/lab/PRIVATE-FINAL-CANDIDATE.md) and
[private settlement](tests/lab/PRIVATE-SETTLEMENT.md).

Built-in workflows do not create proposal receiver agents, call
`changes_finalize`, or commit dispositions. Semantic workflow output remains
separate from the durable application result.

Only applied and retired private writers deliver normal `completed` results.
Verification failure, live conflict and interrupted execution remain nonretryable;
failed/conflicted authored output stays available as `semanticResult`.

An empty proposal is accepted only when immutable Q and P inventory is empty.
Protected-only selections refuse in both settlement contracts. Nested `.git`
components receive the same protection as top-level Git authority.

Final verification profiles admit test and diagnostic commands only. Each gate
must name its commands or explicitly state why it is not applicable. Diff and
secret policies, separate reviewer agents and scratch-path policies are not
supported profile fields; admission rejects them rather than recording unused
obligations.

## Built-ins

- `execute-plan`: bounded planning, sequential execution, and replanning.
- `goal`: bounded worker/reviewer correction loops.
- `optimize`: measured checkpoint experiments with exact restoration.
- `research`: bounded parallel research followed by synthesis.
- `package-audit`: bounded package lanes followed by synthesis.

Goal/plan objective status is workflow-owned and survives final narrative
summarization. Their final summarizers and independent goal reviewer are
read-only. A completed plan ID cannot acquire different objectives/checks in
a replan; correction work must use a new ID. Partial work retains its remaining
tasks and classification even if its verified proposal is applied.
The optimizer's final summarizer is also read-only. The held final P must match
the accepted best checkpoint before inventory/candidate construction. Any
later source, topology or out-of-scope change refuses final settlement.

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
