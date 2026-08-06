# Proposal workspace model

This document describes the filesystem and data-plane design for
proposal-native workflows. It is the reference for source capture, Q/W/P/C/F
objects, project confinement, auxiliary roots, publication, live apply, and
terminal cleanup.

The checked-in policy keeps `productionAdmission: false`. These mechanisms
have been exercised through the isolated guest and disposable-host admission
paths; that validation does not enable production mutation.

Process identities, systemd services, and broker protocols are documented in
[ORCHESTRATION.md](ORCHESTRATION.md). Trust assumptions and mandatory
invariants are documented in [SECURITY.md](SECURITY.md).

## Design goals

A proposal workspace must:

- capture manual live changes atomically at launch;
- start independently of project or release file count;
- expose only the semantic project subtree, never ancestor siblings;
- isolate the writer from the live project and from other runs;
- represent every required nested Btrfs subvolume explicitly;
- inventory and publish only bounded, validated changed paths;
- preserve third-party live changes as conflicts rather than overwrite them;
- recover every durable transition after process or machine failure; and
- retire large ancestor snapshots after terminal evidence is durable.

The implementation targets one Linux/Btrfs host. It deliberately has no
recursive-copy fallback for proposal-native source capture.

## Terms and authority

| Term | Meaning |
| --- | --- |
| **live project** | The canonical host project selected by the Pi session. |
| **ancestor** | The nearest mounted Btrfs subvolume containing a project root. |
| **project prefix** | The project path relative to that ancestor. |
| **semantic root** | `.` for the primary project or a declared project-relative auxiliary path. |
| **physical authority** | Filesystem, subvolume, generation, UUID, mount, and object identity recorded for one Btrfs object. |
| **semantic view** | A project-only idmapped mount presented to a coordinator, provider, writer, verifier, or publisher. |
| **Q/W/P/C/F** | Accepted source, writable proposal, immutable proposal, curated projection, and immutable final projection. |

Host paths in the small run context are semantic admission input. Root derives
the ancestor, store, object paths, and mount identities. A caller cannot
choose a snapshot destination or physical operation argument.

Canonical receipts bind semantic paths to physical authority. Filesystem
names alone never establish authority.

## Closest-ancestor source capture

For each proposal-native run:

1. Materialization canonicalizes the live project root and working directory.
2. A descriptor-safe native inspection finds the nearest containing Btrfs
   subvolume and mount root.
3. Root creates or recovers a fixed `.pi-workflow-store` nested subvolume at
   that filesystem's mount root.
4. Root creates a fresh read-only Q snapshot under the run's derived store.
5. Root records a canonical source receipt containing the ancestor authority,
   Q authority, project prefix, working-directory prefix, and run/context
   hashes.
6. The coordinator receives an idmapped read-only view of only
   `Q/<project-prefix>`.

No launch-time proposal operation walks, copies, or hashes every project
entry. Snapshot cost scales with filesystem-boundary count, not project file
count.

All primary and auxiliary Q snapshots are created before settled Q
inspections are recorded. Later inspection must preserve identity and may
only observe a nondecreasing Btrfs generation. This avoids treating snapshot
creation order as source drift.

### Per-filesystem stores

Each participating Btrfs mount has one root-owned mode-0700
`.pi-workflow-store` subvolume. Per-run storage below it is deterministic and
derived from the exact run ID. Primary and auxiliary roots on different
filesystems therefore use independent stores.

The store is not user-selected workspace content. Root validates its custody,
subvolume identity, filesystem UUID, metadata UUID, and expected path before
reuse.

## Declared auxiliary roots

Btrfs snapshots do not recursively include nested subvolumes. A required
nested subvolume must therefore be declared explicitly in the project root:

```text
.pi-workflow-auxiliary-roots.json
```

The file is canonical JSON with format `pi-workflow-auxiliary-roots`, format
version 1, at most 16 roots, and a hash over the declaration body. For one
auxiliary subvolume at `data`, the exact file is:

```json
{"declarationHash":"sha256:0bfc7bb885742af2d1b22dc6ceffef8044b244c62854f5b515b7a62195387ba5","format":"pi-workflow-auxiliary-roots","formatVersion":1,"roots":[{"path":"data"}]}
```

The file ends with one newline. Paths must be canonical project-relative
proposal paths. They cannot be `.`, overlap each other, select Git authority,
or select workflow-internal paths.

At privileged admission, every declaration must resolve to an exact nested
Btrfs subvolume distinct from the primary ancestor. Root independently
captures its Q and records its physical authority. The runtime then mirrors
W/P/C/F objects for that semantic root.

Views graft each auxiliary object at its declared semantic path. Mount
propagation is private, so a graft in one run or lifecycle view cannot leak
into another. An undeclared nested subvolume is not copied recursively and
receives no workspace authority.

## Q/W/P/C/F lifecycle

Each semantic root has an independent physical lineage. Corresponding primary
and auxiliary objects share semantic object IDs and lifecycle roles.

### Q — accepted source

Q is the fresh, read-only snapshot captured at launch. It includes live manual
changes that existed before capture. Changes made to the live project after Q
are not silently adopted.

### W — writable proposal

W is a writable snapshot derived from Q. Only the dedicated UID/GID 2000
writer receives a read-write idmapped view. The provider and semantic
coordinator receive read-only project-confined views and request bounded
write, edit, delete, or command operations through the writer protocol.

Producer handoff closes mutation admission, freezes the writer cgroup,
revalidates credentials and mounts, and captures P. The writer is then stopped
and its process and mount absence are proved.

Before that single handoff, proposal-native workflows may take internal
read-only experiment checkpoints of W. Each checkpoint snapshots the primary
root and every declared auxiliary root under one derived object ID, then
records the exact Q-relative inventory. Evaluators receive only a confined
read-only checkpoint view.

An accepted experiment leaves its measured state in W and becomes the next
best-state authority. Rejecting an experiment restores only changed state
inside the caller-admitted write prefixes through the mediated writer,
captures a fresh verification checkpoint, and requires its complete
Q-relative inventory hash to match the prior accepted checkpoint. A mismatch
fails closed. Experiment checkpoints are not P, C, F, or accepted source;
the host retires them before P capture.

### P — immutable proposal

P is the read-only proposal snapshot captured from W. A no-file-data Btrfs
send stream between Q and P supplies physical changed-state input.

An empty producer claim is explicit: `intendedPaths` must be empty. The host
still captures P and computes the complete primary-plus-auxiliary inventory.
The claim proceeds only when that inventory contains no Q→P change.

The inventory parser:

- validates the bounded stream grammar;
- compacts temporary rename and unlink names to exact final state;
- rejects persistent state outside the project prefix;
- strips the physical project prefix before semantic publication;
- routes auxiliary changes to their declared semantic roots;
- rejects protected paths, unsupported types, unsafe names, and excessive
  changed state; and
- records an immutable inventory and protected set.

Temporary physical names outside the project prefix are permitted only when
exact state compaction proves that they leave no persistent sibling change.

### C — curated projection

The proposal receiver classifies every observed non-protected change. Selected
changes are projected from Q/P into a writable C through descriptor-relative
operations. Selection binds exact object identities, inventory revision,
changed-path state, and publisher policy.

The publisher sees separate mounts:

- physical-authority roots for Btrfs identity checks; and
- project-only semantic roots for file operations.

This keeps physical inspection possible without exposing ancestor siblings to
semantic traversal.

### F — immutable final projection

After publication, C becomes the read-only F authority. Verification runs
from a fresh writable derivative of F; verification writes are discarded.
Clean evidence binds F, the selected manifest, profiles, environment, gates,
process absence, and the receiver's current acknowledgement.

The receiver commits exactly one applied, conflicted, or rejected disposition.
A stale or failed verification cannot authorize acceptance.

Mutable W and C are not reused as accepted source.

## View confinement

Workers receive only the project-relative subtree and declared grafts.
Ancestor snapshot roots are never worker roots.

Native view creation and inspection verify:

- source subvolume identity and recorded generation;
- project and working-directory prefixes;
- target UID/GID mapping;
- mount ID and mount options;
- expected read-only or read-write state;
- exact auxiliary graft source and semantic destination; and
- private mount propagation.

Descriptor-relative readers use `openat2` confinement with
`RESOLVE_BENEATH`, `RESOLVE_NO_MAGICLINKS`, and
`RESOLVE_NO_SYMLINKS`. Cross-mount traversal is allowed only where a reviewed
semantic view deliberately contains an auxiliary graft.

There is no host-project fallback for provider, writer, inventory, projection,
verification, or apply.

## Inventory and protected state

Inventory is changed-path authority, not a complete source manifest. Unchanged
snapshot content remains opaque.

Every changed entry has bounded path, type, mode, size, state, and operation
evidence. The host rejects:

- changes outside the admitted primary or auxiliary semantic roots;
- project-internal workflow authority;
- Git authority and unsafe repository state;
- special files and unsupported transitions;
- escaping or malformed symlinks;
- unaccounted changed state;
- excessive path counts, file sizes, aggregate bytes, output, or artifacts;
- selection that does not match current inventory; and
- projection state that no longer matches Q/P authority.

The producer handoff reports intent but has no selection authority. The
receiver must classify every eligible observed change before settlement.

## Conflict-preserving live apply

Live apply is serialized with a kernel `flock` and handles each selected path
from descriptor-relative state:

- live state equal to Q may be replaced with selected F;
- live state already equal to F is idempotently accepted;
- any third state is preserved and recorded as a conflict.

Create and delete use no-replace semantics. Replacement uses exchange
semantics. Rename handling validates both endpoints and rejects symlink
traversal.

The same rules apply independently to declared auxiliary roots. A workflow
cannot turn auxiliary authority into access to sibling paths or the containing
ancestor.

This mechanism is not a backup and does not prove that model-generated
changes are correct. It prevents silent overwrite of live state that changed
after Q.

## Terminal evidence and cleanup

Large ancestor snapshots can pin unrelated extents. Terminal runs therefore
replace Q/W/P/C/F retention with bounded root-owned evidence.

After a run result and proposal disposition are durable, privileged cleanup:

1. validates the exact run binding, run database, proposal database, source
   receipt, and one proposal epoch;
2. writes canonical terminal evidence before deleting any object;
3. retains semantic hashes for run result, inventory, protected set,
   settlement, apply or rejection, selected paths, and every physical object;
4. retains exact intended file or symlink bodies needed to explain conflicted
   selected paths;
5. caps aggregate terminal evidence and retained bodies at 64 MiB;
6. transfers terminal receipt custody only after evidence is durable;
7. verifies each primary and auxiliary Q/W/P/C/F identity, read-only state,
   expected parent, receipt, and absence of child subvolumes;
8. retires exactly the known objects and per-run storage roots; and
9. writes a canonical cleanup receipt.

Cleanup is idempotent. A durable evidence file is the deletion intent. If the
launcher or machine stops after partial retirement, startup reconciliation
validates the same authority and completes the remaining deletions. Changed,
unknown, unsafe-custody, or child-bearing objects fail closed.

Applied, conflicted, and rejected dispositions preserve their terminal
meaning after snapshots disappear. The run's ordinary database, proposal
database, terminal evidence, selected conflict bodies, source receipt, and
cleanup receipt remain until explicit run deletion.

## Ordinary read-only workspaces

Read-only workflows do not use the privileged proposal lifecycle. Their
launch snapshot is materialized under the run context with the ordinary
storage identity and bounded source policy. Read-only and temporary command
effects receive disposable views derived from admitted state; temporary
changes are discarded.

Replay imports, artifact bodies, and ordinary snapshots use Btrfs reflinks
where their contracts require them. Proposal projection deliberately creates
fresh regular-file inodes.

## Recovery rules

Recovery consumes canonical records and exact physical identity. It never
reconstructs authority from model prose or an object directory name.

- A Q without its required receipt is not inferred as valid source.
- A writer handoff is resumed only from its recorded lifecycle boundary.
- Settled inventory, projection, verification, and application effects are
  not repeated merely because a coordinator restarted.
- Unknown mutable or immutable objects are not automatically adopted.
- Cleanup can resume only after exact terminal evidence validation.
- A later run always captures a fresh Q; it never treats retained F or
  terminal evidence as current live source.

There are no schema migrations for old workspace formats. Rebuild storage
rather than attempting an undocumented conversion.

## Current performance

The ancestor-snapshot design removed project-file-count scaling from proposal
materialization:

| Measurement | Observed |
| --- | ---: |
| Kernel Btrfs snapshot from an existing ancestor | approximately 12–18 ms |
| Five-run durable materialization median, empty fixture | 184.50 ms |
| Five-run durable materialization median, 10,000-file fixture | 183.14 ms |
| One-shot materialization, empty fixture | 157.14 ms |
| One-shot materialization, newly written 10,000-file fixture | 218.58 ms |

The remaining startup delay is process orchestration and agent construction,
not project traversal. Exact timing boundaries and the outstanding benchmark
matrix are in [ORCHESTRATION.md](ORCHESTRATION.md#startup-performance).

## Acceptance requirements

Workspace changes are complete only when acceptance demonstrates:

- no proposal launch-time walk or hash of all project files;
- Q creation below 100 ms for tiny and large ancestors;
- project-only worker views with no ancestor-sibling access;
- rejection of persistent physical mutation outside admitted prefixes;
- fresh pre-launch manual changes in Q;
- conflict protection for post-Q live changes;
- deterministic primary and auxiliary Q/W/P/C/F behavior;
- applied, conflicted, rejected, restart, and partial-cleanup recovery;
- retirement of all ephemeral primary and auxiliary snapshots; and
- network-off, mount-free, store-free cleanup of the disposable validation
  environment.
