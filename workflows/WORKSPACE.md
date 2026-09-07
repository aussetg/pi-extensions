# Workspace model

The filesystem is the authoritative proposal evidence.

## Objects

| Symbol | Meaning |
| --- | --- |
| Q | Immutable accepted source captured at launch. |
| W | Mutable workspace owned by one semantic scope. |
| Sₙ | Immutable checkpoint captured at an agent or fork boundary. |
| P | Final immutable proposal captured from root W. |
| C | Curated projection derived from Q, P, and host policy. |
| F | Immutable verified projection authorized for application. |

Q, Sₙ, P, and F are read-only Btrfs subvolumes. C is a temporary,
host-owned writable projection from which immutable F is captured. W is the
only writable project mount visible to an agent.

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
/evidence/
  index.json
  current/
    instruction.md
    notes/
  incoming/
    <causal-entry>/
      handoff.json
      result.json
      instruction.md
      workspace/   # optional immutable checkpoint mount
/outputs
```

Coordinator host paths are not model-visible paths. Systemd binds exact host
views to the fixed worker destinations.

Incoming workspaces are always read-only. Notes are the only writable evidence
path. Evidence mounts never enter P, C, F, or live application.

## Project views

The project can occupy a prefix inside a larger Btrfs subvolume and can include
admitted auxiliary roots. The runtime constructs one semantic project view:

- primary project prefix at `/workspace`;
- admitted auxiliary roots grafted at their semantic paths;
- no ancestor siblings;
- no storage control directories; and
- no caller-selected mount target.

The same mapping is used for checkpoints, evidence, inventory, projection, and
application.

## Physical store placement

Physical workspace objects do not live below
`~/.pi/agent/workflow/`. For each participating Btrfs mount, the privileged
broker derives exactly one reserved path from the kernel-reported mount root:

```text
<mount root>/.pi-workflow-store/
└── runs/
    └── <run ID>/
        ├── trees/
        └── auxiliary/
            └── <semantic-path hash>/
                ├── trees/
                └── receipts/
```

The store is a root-owned nested Btrfs subvolume with mode `0711`. The broker
creates it lazily on the first workspace-bearing run for that mount and then
reuses it. The caller supplies only a run ID; it cannot choose the mount root,
store path, directory modes, object names, or physical operations.

The store is anchored at the mount root rather than the project root because
Btrfs snapshots and their destination must belong to the same filesystem.
The project itself can be an ordinary directory inside a larger snapshotable
ancestor. A dedicated project mount naturally receives its store at that
mount's root. Every admitted auxiliary root on another mount receives
independent storage there.

Making the store a nested subvolume prevents an ancestor snapshot from
recursively capturing workflow objects. Agent mount namespaces expose only
the project-relative prefix and admitted auxiliary roots; they never expose
the storage-control tree.

The shared `.pi-workflow-store` is persistent infrastructure, not one run's
temporary directory. Terminal settlement retires mutable and temporary
objects, but successful runs retain replay-authoritative immutable
checkpoints until explicit `/flow delete`. Verified deletion removes the
run-specific subvolumes, receipts, directories, and qgroup authority. It does
not remove the shared store. Read-only runs can therefore leave an empty
shared store after their private objects are discarded.

Manual file deletion is not a supported cleanup path. An ordinary recursive
remove cannot safely retire nested Btrfs subvolumes or the corresponding
root-owned receipts and quota state. Administrative store removal requires
all affected runs, replay references, mounts, and workflow services to be
inactive and must use the reviewed physical cleanup path.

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

## Terminal evidence and cleanup

Before P capture, the runtime reconstructs recorded fork objects and immutable
agent checkpoints when necessary. This makes cleanup complete after a
coordinator restart.

After terminal settlement:

- all agent and evidence views are unmounted;
- immutable temporary checkpoints are retired according to retention policy;
- branch workspaces are retired;
- root W and temporary C/F objects are retired when permitted;
- run-specific services are inactive and collected; and
- the managed tree parent returns to its expected custody.

Cleanup fails closed on unknown mounts, children, changed Btrfs identities, or
foreign objects.
