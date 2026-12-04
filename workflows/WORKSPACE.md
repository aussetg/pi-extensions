# Workspace model

The filesystem is the authoritative proposal evidence.

**Connected private subset:** each physical scope owns one held W. Sequential
agents continue that W; forks create independent derivatives for concurrent
lanes and leave the parent dormant. SDKs start read-only; an original-admission
grant can expose writes only to the exact issued W. Capture follows whole-group
drain. Joins resume the unchanged parent and expose full immutable branch
filesystems as evidence alongside committed handoffs. They never merge files.
Reviewed commands use independent immutable inputs or disposable temporary
derivatives. Measurement holds an immutable current tree until experiment
disposition; rejection replaces root W with a fresh derivative of the held
best tree, preserving rejected trees as evidence. This is exact rollback,
not a filesystem merge or proposal acceptance.
Writer workflows now capture P from final root W, inventory the complete Q→P
delta, select non-protected changes, project fresh C and clean-import F.
Whole-tree comparison checks F against that selection. Admitted tests and
diagnostics run in fresh writable F derivatives; their writes stay outside F.
The held owner then commits acceptance, applies selected exact Q/F paths with
conflict checks, and retires mutation authority by sealing all retained run
objects read-only. Complete application and retirement deliver normal success;
unresolved work stays nonretryable. See
[private settlement](tests/lab/PRIVATE-SETTLEMENT.md),
[private final candidates](tests/lab/PRIVATE-FINAL-CANDIDATE.md),
[private concurrent scopes](tests/lab/PRIVATE-CONCURRENT-SCOPES.md) and
[private commands and optimization](tests/lab/PRIVATE-COMMANDS-OPTIMIZATION.md).

## Objects

| Symbol | Meaning |
| --- | --- |
| Q | Immutable accepted source captured at launch. |
| W | Mutable workspace owned by one semantic scope. |
| Sₙ | Immutable checkpoint captured at an agent or fork boundary. |
| P | Final immutable proposal captured from root W. |
| C | Host-policy projection of Q plus selected non-protected changes from P; not LLM-curated evidence. |
| F | Immutable clean candidate; verification and settlement are required before application. |

Q, Sₙ, P, and F are read-only Btrfs subvolumes. C is a temporary,
host-owned writable projection from which immutable F is captured. W is the
only writable project mount visible to an agent.

Incoming snapshots are evidence, not publication inputs. A downstream writer
can copy chosen branch work into W; that copy then becomes an ordinary proposal
change. Files left only in an incoming snapshot do not enter P. Sequential
workers already share W, so their earlier edits remain unless changed or
removed. Final host selection does not distinguish useful source from unwanted
scratch files left in root W. See
[evidence handoff versus settlement](ORCHESTRATION.md#evidence-handoff-is-not-final-settlement).

## Baseline import and ignored paths

At launch, `context/project.json` captures the Git ignore policy as the user:
the rules from global excludes, `info/exclude`, ancestor and nested `.gitignore`
files, the case setting, and the tracked paths. The pinned matcher resolves
existing ignored names for baseline import and new names in every immutable
tree before content inspection. Rules are never reread from W, P or the live
project; later rule edits cannot change the current run's publication scope.
Tracked files and their directory ancestors stay visible, while new siblings
still obey the admitted rules. A whole ignored directory is one exclusion,
but a directory merely containing ignored files is not. A project outside Git
ignores nothing. Intake hashes the complete context into admission. Older
path-list-only admissions require a rebuild.

| Path | In Q, W, C, F | Compared, selected, applied |
| --- | --- | --- |
| Tracked or untracked source | yes | yes |
| Ignored `node_modules` tree | yes, so `npm test` works in verification | no |
| Any other ignored path | no | no |
| Top-level `.git` | no (mounted read-only instead) | no |

An agent edit to an ignored path is therefore never applied. If an agent
deletes a directory that still holds ignored files in the live project,
application conflicts instead of deleting them.

The root import (`bootstrap-storage`) copies each source entry into a fresh
storage-owned inode. Hardlinked and foreign-owned files are admitted when the
storage user could read them (directories: read and traverse) under plain
DAC; anything else refuses the run, so Q never exposes a file the user could
not read. Copies keep permission bits only, always owner-readable. Regular
files are reflinked when the project and store share a filesystem, so unchanged
bytes cost no time and no run quota; otherwise they are copied.

Comparison first resolves ignored names from directory entries, without
reading file content or following symlinks. One native process (`tree`) then
hashes the non-ignored paths. Each object's result is cached with its admitted
policy; later reads recheck only its subvolume inspection. Import and comparison share
the storage policy bounds: 100,000 entries, 4 GiB aggregate, 512 MiB per file,
depth 128.

Clean import syncs the complete new Btrfs tree before sealing it read-only,
then syncs the seal before rereading and verifying the frozen tree. It does
not sync each dependency file separately. No import receipt is published
before those durability and integrity checks complete.

A stop during preparation cancels the native helper and waits for its actual
exit before releasing custody. No agent starts; partial private objects remain
retained and the owner publishes `stopped`.

## Scope ownership

One semantic scope owns one mutable W:

- sequential calls continue that W;
- a structured fork snapshots the parent and creates one derivative per lane;
- the parent remains mounted out and dormant while lanes run;
- a join resumes the parent and mounts every terminal lane checkpoint as
  outcome-bearing evidence;
- retries, replay, rollback, and evaluators receive explicit derivatives or
  restoration operations rather than silently replacing continuation state.

A failed turn can leave an immutable observational checkpoint. It does not
become continuation state unless retry policy explicitly selects it.

## Agent mounts

The worker sees:

```text
/workspace
/inputs/
  index.json
  current/
    instruction.md
    invocation.json
  incoming/
    <causal-entry>/
      handoff.md
      result.json
      instruction.md
      workspace/   # optional immutable checkpoint mount
  effects/         # committed command/measurement results and artifacts
/evidence/current/notes/
/outputs
```

Coordinator host paths are not model-visible paths. The private native owner
mounts exact held views at fixed worker destinations.

Incoming workspaces are always read-only. Notes are the only writable evidence
path. Evidence mounts never enter P, C, F, or live application.

## Project views

The project can occupy a prefix inside a larger Btrfs subvolume. The run's
project binding names that ancestor subvolume; `context/project.json`
(`{"projectRoot": "/abs/path"}`) names the human project inside it, which
settlement applies to and attention is grouped by. The runtime constructs one
semantic project view:

- project prefix at `/workspace`;
- no ancestor siblings;
- no storage control directories; and
- no caller-selected mount target.

The same mapping is used for checkpoints, evidence, inventory, projection, and
application.

## Physical store placement

Physical workspace objects do not live below `~/.pi/agent/workflow/`. A private
run keeps Q, W, P, C and F as Btrfs subvolumes in its root-private workspace,
`<binding root>/<run ID>.workspace-intake/workspace/`, with names derived from
the run and admission. The caller supplies only a run ID; it cannot choose the
path, directory modes, object names, or physical operations.

The workspace must be on the project's Btrfs filesystem because Btrfs
snapshots and their destination must belong to the same filesystem, and the
run qgroup, when quotas are enabled, is created there. Quota-disabled filesystems
use the same workspace and custody without per-run disk-space limits. The project itself can be an ordinary directory
inside a larger snapshotable ancestor. Agent mount namespaces expose only the
project-relative prefix and admitted inputs; they never expose the workspace.

An ordinary run keeps its immutable launch snapshot in the run's own root-owned
`trees/` directory.

Terminal settlement retires mutable and temporary objects. There is no run
deletion. Manual file deletion is not a supported cleanup path. An ordinary
recursive remove cannot safely retire nested Btrfs subvolumes or the
corresponding root-owned receipts and quota state.

## Git metadata

Project `.git` metadata is mounted read-only. Agents can inspect repository
state, but inspection cannot refresh the proposal's Git index. The worker
environment sets `GIT_OPTIONAL_LOCKS=0` and disables system Git configuration.

Git metadata is not semantic proposal content. Inventory and projection retain
the protected-path policy as a second line of defense.

## Checkpoint capture

Checkpoint capture is permitted only after the agent service is inactive and
its cgroup has no descendants. Each root records:

- semantic path;
- managed object parent;
- project-relative prefix;
- Btrfs filesystem, metadata, subvolume, and parent identity;
- read-only state;
- authority and receipt hashes; and
- deterministic operation and scope identity.

Recovery rejects caller-controlled storage names or changed physical
authority.

## Evidence visibility

An operation can see only causal predecessors:

- earlier calls in its scope;
- inherited parent calls before the fork cursor; and
- completed lane calls after a structural join.

Sibling lanes cannot see each other while running. A joining agent sees lane
terminal checkpoints and bounded handoffs, but it decides how to combine them.
There is no intermediate agent filtering evidence. Handoffs are orientation,
not exhaustive manifests: full immutable workspace mounts preserve unpublished
work too. The runtime validates producer identity, integrity and causal
visibility; the downstream worker judges relevance and correctness.

## Terminal evidence and cleanup

A private run ends inside its owner. After authored control returns and every
issued group drains, the owner seals scratch read-only and retains it. A writer
run succeeds only after complete publication and read-only retirement of its
retained run graph; nothing is deleted. Objects, root-owned lifecycle records
and terminal evidence stay under the binding root.

A failed launch acknowledgment never permits recursive removal of a published
run. Its database, invocation, capsules, and physical receipts remain available
for reconciliation even when startup reports an error.

There is no run deletion, so retained objects and quotas stay until an operator
removes them. An interrupted run keeps its objects too: `/flow reconcile` only
seals its scratch and publishes its outcome.
