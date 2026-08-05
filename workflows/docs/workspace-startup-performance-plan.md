# Workspace startup performance plan

## Objective

Make proposal-native workflows useful for short, routine tasks by removing
startup work that scales with the number of files in the project or release.

Targets for a warm interactive launch:

| Stage | Target |
| --- | ---: |
| Capture immutable source Q | 10–25 ms |
| Publish run database and context | 20–50 ms |
| Privileged admission and binding | 10–50 ms |
| Create W, idmapped views, writer, and agent service | 50–150 ms |
| Total before the agent process is ready | below 300–500 ms |

The hard requirement is that initial workspace creation take less than one
second. It should ideally be far below one second and independent of project
file count.

## Threat model and design priority

The primary purpose of workspace snapshots is to isolate workers from the live
project and from each other. Snapshot contents do not need to be confidential
from the parent Pi session: that session already has the user's full filesystem
authority.

The root boundary still matters because UID 1000 does not have root authority.
Workers must not be able to turn workflow access into arbitrary root execution.
However, retaining unrelated files in a root-controlled ancestor snapshot is
not by itself a confidentiality failure for this use case.

Optimize for this one Linux machine and its Btrfs layout. Prefer a simple,
explicit design over preserving the existing bootstrap model.

Every architectural change in this document is committed scope. The
implementation order separates reviewable changes; it does not classify later
items as optional. The final design includes closest-ancestor snapshots,
bounded snapshot retention, install-time release sealing, a persistent
privileged physical-operation broker, direct systemd D-Bus control, and a
UID-1000 semantic coordinator.

## Current implementation status

Completed and validated:

- descriptor-safe Btrfs path identity and closest-ancestor discovery;
- mount-root and fixed per-mount store-path derivation without a file-tree
  walk;
- complete release verification during installation;
- root-owned canonical installed-release attestation;
- constant-size launch verification of the attestation and manifest;
- an installed authority table for the four fixed proposal-native built-ins;
- fast source, transformed executable, definition, and snapshot validation
  against that installed authority;
- removal of duplicate complete release verification in the coordinator;
- persistent native `SO_PEERCRED` gate with one preloaded Node broker;
- systemd readiness notification after release verification and Node loading;
- monotonic per-stage privileged launch timing;
- root-only creation and exact recovery of the fixed
  `.pi-workflow-store` nested subvolume on each admitted filesystem;
- fresh per-run read-only Q snapshots of the closest ancestor, with canonical
  root-owned receipts and the exact project/cwd prefixes;
- proposal materialization that publishes only a small semantic context and
  a per-run proposal database, without copying or walking project content;
- Q/W/P/C/F ancestor snapshots with project-subtree-only source, writer,
  provider, and publisher views;
- changed-state confinement that discards inert Btrfs send temporary names,
  rejects persistent changes outside the project prefix, and strips the
  prefix before semantic inventory;
- prefix-aware projection inspection, verification, and live apply;
- declared nested-subvolume auxiliary roots with independent Q→W→P→C→F
  lineage and grafted semantic views;
- bounded root-owned terminal evidence, conflict-body retention, recoverable
  primary/auxiliary snapshot retirement, and persistent-broker startup
  reconciliation;
- a dedicated descriptor-bound native physical broker as the only process
  retaining `CAP_SYS_ADMIN`;
- capless proposal semantic coordination and run-database execution as
  UID/GID 1000 with `NoNewPrivileges=yes`;
- reviewed direct systemd D-Bus launch, typed inspection, lifecycle control,
  and signal-assisted waiting without privileged-boundary `systemd-run` or
  `systemctl`;
- deterministic esbuild packaging of the coordinator, privileged launcher,
  agent, control, writer, inventory, and image-worker runtimes into nine
  artifacts, including bounded TypeScript libraries and image support;
- install-time validation of the complete 20,035-file dependency input
  followed by installation without `node_modules`;
- `fs-verity` sealing of every installed release file, the installed
  attestation, copied native workers, systemd units, and launch environment,
  with constant-time manifest-digest verification in the native launcher;
- frontend-free reconstruction of admitted proposal invocations, batched
  context/database durability, smaller sealed coordinator and launcher
  bundles, install-time Node compile-cache prewarming, and parallel writer
  view validation;
- guest validation of ancestor snapshot behavior, fast release verification,
  persistent broker operation, exact Q→W→P→C→F mutation, cleanup, and
  network-off restoration.

Implementation commits:

```text
4415abe Cut privileged proposal admission to fixed authority
d822505 Discover closest Btrfs workspace ancestor
9178dff Create per-filesystem ancestor source snapshots
b06539c Run proposal workspaces from ancestor snapshots
7ca2718 Support declared auxiliary subvolume roots
d569e2b Retire terminal proposal snapshots with bounded evidence
4c62a7d Finalize privileged physical operation broker
2f9d85d Run proposal semantics as storage identity
7c0a154 Control proposal systemd units through D-Bus
d370c65 Bundle and fs-verity seal privileged runtime
ba3c581 Cut proposal startup latency
```

The latest complete prefix-confined guest release validated in this
implementation slice is:

```text
sha256:b01ded4827b2e05d0f54f90e8826fd5639d9ad6875d6b8c4cc42a43084d1f8ee
```

It remains guest-only with `productionAdmission: false`. The host installation
was not replaced while this work was in progress.

Still required:

- complete the warm/cold filesystem and million-file benchmark matrix;
- if the 300–500 ms objective is revisited, reduce writer/systemd and agent
  worker process startup rather than project workspace creation.

## Current measurements

Measurements used release:

```text
sha256:2d889584ed23813068bf59e1ec3477e218261cd0e1eac0d7e8aed33036c4e088
```

Guest benchmark on kernel `7.1.5-1-cachyos`:

| Operation | Median | p95 |
| --- | ---: | ---: |
| Verified bootstrap Q, two files | 55 ms | 67 ms |
| Verified bootstrap Q, 1,000 files / 4 MiB | 10.6 s | 11.2 s |
| Btrfs snapshot from an existing checkpoint | 12.2 ms | 14.2 ms |

The slow bootstrap is not the Btrfs subvolume creation. It traverses every
entry, reflinks every regular file, hashes source and destination state,
synchronizes the result, marks Q read-only, and verifies the complete tree.
It is dominated by file count.

The disposable host acceptance took approximately 8.8 seconds before the
producer agent started:

| Stage | Observed time |
| --- | ---: |
| Cold Pi process to durable run | 2.3 s |
| Privileged admission and transient coordinator launch | 5.7 s |
| Coordinator start to writer workspace and agent readiness | 0.8 s |

The 2.3-second measurement includes cold standalone Pi and extension startup.
An already running interactive Pi session should not be charged that entire
cost, so warm-session timings must be measured separately.

The release dependency inventory currently contains approximately 20,686 files
and 182 MiB of file data. Privileged launch walks and hashes that dependency
tree, then the root coordinator verifies the release again. This is the main
known privileged-admission cost.

An initial implementation replaced launch-time inventory verification with a
root-owned install attestation. In `pi-kernel-lab`, verification of the
attestation and manifest measured:

| Verification | Observed time |
| --- | ---: |
| Attestation path, warm median | 1.45 ms |
| Attestation path, warm p95 | 1.95 ms |
| Complete release verification, warm | 3.37 s |

The resulting socket request and transient coordinator launch took about
2.20 seconds. Release verification is no longer the dominant part of that
request; per-request Node startup, module loading, `systemctl`, and
`systemd-run` remain substantial. This confirms that the persistent broker and
direct systemd D-Bus work are required rather than optional refinements.

A persistent native gate with one preloaded Node broker was then validated in
`pi-kernel-lab`. It retains the exact public frame and native `SO_PEERCRED`
check, starts at installation, and reports readiness only after Node has loaded
and verified the release. The first fresh run launch measured about 1.14
seconds; repeated launches measured about 0.44–0.52 seconds. This removes
per-request Node loading but confirms that run validation and subprocess-based
systemd control still dominate the remaining request.

Stage timing showed that independently reconstructing and typechecking the
complete invocation snapshot consumed 0.6–1.2 seconds of that request. The
release now carries a root-attested authority table for the four fixed
proposal-native built-ins. Admission compares the run's source, transformed
executable, definition hash, and snapshot hash directly with that installed
authority. Full invocation validation still occurs in the semantic runtime,
but root admission no longer invokes the TypeScript frontend or Ajv.

With that change, two fresh guest admissions measured 52.95 ms and 44.74 ms
inside the broker, or 57.83 ms and 47.63 ms for the complete UID-1000 socket
round trip. The representative second launch broke down as:

| Stage | Time |
| --- | ---: |
| Release, policy, path, and database snapshot checks | 1.16 ms |
| SQLite integrity and fixed run record validation | 6.53 ms |
| Installed proposal authority and context validation | 1.46 ms |
| Durable root binding and directory sync | 23.23 ms |
| Unit inspection and transient coordinator start | 12.33 ms |

The proposal runtime now uses a reviewed native `sd-bus` manager instead of
`systemd-run` and `systemctl`. Warm direct-D-Bus unit inspection and transient
coordinator submission measured 2.72 ms and 3.23 ms respectively. Fixed
property reads are typed, lifecycle waits retain one bus connection and wake
on systemd signals, and the physical API no longer names or executes
`/usr/bin/systemctl`.

The broker's first per-filesystem physical-operation slice was then validated
in `pi-kernel-lab`. It creates or recovers the fixed root-owned nested store
and snapshots the closest ancestor to a deterministic per-run read-only Q.
Changing the live project after admission did not change the captured project
subtree. No project files were walked or hashed.

Two repeated launches after avoiding duplicate ancestor discovery measured:

| Stage | First | Second |
| --- | ---: | ---: |
| Derive/validate ancestor and store | 25.19 ms | 14.74 ms |
| Create Q, validate prefixes, and sync receipt | 48.69 ms | 54.02 ms |
| Complete privileged request | 120.06 ms | 109.63 ms |
| UID-1000 socket round trip | 124.31 ms | 113.22 ms |

These measurements still include the old managed bootstrap performed before
admission, and the new Q is not yet the semantic launch source. The next slice
must expose only `Q/<project-prefix>` and remove that bootstrap. The Q stage
above also includes parent and receipt durability; the kernel snapshot itself
remains the earlier measured approximately 12 ms operation.

The next implementation slice removed that bootstrap entirely for
proposal-native runs. The materializer now records the nearest ancestor
authority, a small semantic context, and an empty per-run proposal database.
The broker creates Q after admission. The coordinator registers that exact Q
as the run's initial accepted lineage and exposes a read-only project-subtree
view to semantic services.

The same prefix confines writer/provider and publisher views. The publisher
gets separate read-only physical-authority mounts for Btrfs identity checks
and project-only semantic mounts for file operations. Inventory first
compacts exact ancestor-relative Q→P state, then rejects changed state outside
the prefix and strips the prefix. This permits inert Btrfs temporary names
outside the prefix without permitting persistent sibling changes.

Guest materialization after module and workflow loading was independent of
fixture file count:

| Project fixture | Durable materialization |
| --- | ---: |
| Two normal project files | 543.12 ms |
| 1,002 project files | 536.69 ms |

The latest launch measured 129.18 ms inside the privileged broker and
132.71 ms for the complete UID-1000 socket request:

| Physical stage | Time |
| --- | ---: |
| Ancestor/store validation | 22.07 ms |
| Durable source parent | 21.65 ms |
| Kernel Q snapshot | 18.29 ms |
| Project/cwd validation | 0.24 ms |
| Durable Q receipt | 21.90 ms |

The guest completed the exact mutation of `value.txt` through Q→W→P→C→F,
clean verification, settlement, and conflict-protected live apply. Only
`value.txt` appeared in the semantic changed-path result. The temporary source
view was absent after coordinator completion.

The hard less-than-one-second materialization requirement is now met without
project-file-count scaling. After the privilege and D-Bus changes, the latest
warm guest materialization took 508.21 ms and the complete privileged request
took 108.22 ms. The direct-D-Bus launch itself is no longer a material
bottleneck, but combined publication and admission is still approximately
616 ms before coordinator work. Further database/context publication work is
required for the 300–500 ms end-to-end target.

The terminal-retention slice validated applied and conflicted outcomes with a
declared auxiliary root. A complete two-root run retired ten Q/W/P/C/F
objects and removed both per-run storage roots. The final release's applied
terminal evidence was approximately 12 KiB. A preceding source build
validated that a conflicted selected file kept its exact six-byte intended
body under the bounded root-owned evidence directory while preserving the
conflicting live file. Replaying cleanup was idempotent, and restarting the
persistent broker recovered a completed final-release run that had not yet
started cleanup. Final applied acceptance release:

```text
sha256:adb6d546d6d5e704e36f4f0edaf192b3831b72f5c72e593348af6759045f1301
```

Archived guest evidence:

```text
~/.local/share/pi-kernel-lab/guest-manifest/terminal-cleanup-acceptance-20260804.tar.zst
sha256:de9bc3ac53bcfa840a098165f41c8884e423b053604a6dd9fd980681f485f830
```

The bundled-runtime guest installation reduced the installed release from
20,035 dependency files plus release files to 280 total regular files. No
installed `node_modules` tree remained. The nine bundled runtime artifacts
occupied 46,764,281 bytes; the complete sealed release occupied 51,904,901
bytes. The installer still validated all 20,035 dependency inputs and
144,440,647 bytes before publishing the release.

Every installed release file returned a SHA-256 `fs-verity` measurement. A
direct write to a bundled coordinator was rejected by the kernel. The
root-owned v2 attestation binds the manifest verity digest, sealed file count
and bytes, seal-catalog hash, and bundled-runtime tree hash. The native
launcher requires verity on the attestation, release manifest, and privileged
runtime entry before starting Node.

The exact final release reached a paused coordinator cleanly in 163.71 ms of
privileged launch time; the bundled coordinator settled in 607 ms. The
immediately preceding functionally equivalent release completed primary and
auxiliary mutation, live apply, and verified retirement of all ten Q/W/P/C/F
objects.

Archived exact-release evidence:

```text
~/.local/share/pi-kernel-lab/guest-manifest/runtime-bundle-fsverity-final-acceptance-20260805.tar.zst
sha256:52d4e2750ac0a20cdf02c38e91d640592da281bfb500a14e3c90d632deb5950a
```

### Remaining startup latency after `ba3c581`

The startup-latency optimization persisted the already reviewed proposal
program so the sealed coordinator does not rerun the TypeScript frontend. It
also batches unpublished SQLite and context durability behind one Btrfs sync
barrier, removes Pi's interactive package root from the sealed coordinator,
prewarms a root-owned Node compile cache during installation, and overlaps
independent writer view and credential checks.

The exact guest release was:

```text
sha256:b01ded4827b2e05d0f54f90e8826fd5639d9ad6875d6b8c4cc42a43084d1f8ee
```

This is not a cold Pi startup measurement. The materialization clock starts
inside an already running Node process after workflow registry and invocation
template preparation. A second clock starts immediately before the privileged
launch socket request. The combined time also excludes provider
authentication, model connection, and first token. First agent telemetry is a
local worker-startup proxy, not proof of model readiness.

The exact release produced this one-run cumulative launch trace:

| Event | Time from launch request | Delta |
| --- | ---: | ---: |
| Privileged socket response | 188.44 ms | 188.44 ms |
| Coordinator telemetry | 303.72 ms | 115.29 ms |
| Attempt recorded | 452.77 ms | 149.04 ms |
| Proposal transition | 514.07 ms | 61.30 ms |
| Writer plan durable | 605.00 ms | 90.93 ms |
| Writer launcher evidence | 668.45 ms | 63.45 ms |
| Writer fully launched | 934.41 ms | 265.96 ms |
| Agent session configuration | 1,047.01 ms | 112.60 ms |
| First agent telemetry | 1,435.55 ms | 388.54 ms |

Durable materialization for that run took 171.19 ms. The composite
materialization-to-agent-telemetry time was therefore approximately
1,606.74 ms:

| Grouped stage | Time |
| --- | ---: |
| Durable run materialization | 171.19 ms |
| Admission and coordinator startup | 303.72 ms |
| Coordinator semantics through writer planning | 301.27 ms |
| Writer service and security validation | 329.41 ms |
| Agent configuration and process startup | 501.14 ms |

The materialization trace attributed its largest portions to the run database
(56.69 ms), workspace-source setup (49.53 ms), the Btrfs durability barrier
(21.56 ms), ancestor authority (19.10 ms), and catalog publication
(12.71 ms). Exact-release one-shot materialization was 157.14 ms for an empty
fixture and 218.58 ms for a newly written 10,000-file fixture. Five-run
measurements with the same materializer implementation had medians of
184.50 ms and 183.14 ms respectively, confirming that no project-tree walk
causes the remaining latency.

The sealed coordinator is approximately 1.3 MiB and the privileged launcher
approximately 622 KiB. The agent worker remains approximately 7.1 MiB.
Install-time compile-cache prewarming reduced repeated standalone agent worker
startup from approximately 330–360 ms to 250–270 ms, but systemd launch,
session construction, and SDK loading still make the complete
writer-to-telemetry interval approximately 501 ms.

The remaining delay is therefore primarily the coordinator→writer→agent
process sequence and its security checks. Further filesystem tuning is
unlikely to reach the 300–500 ms end-to-end objective. Future work should
evaluate a persistent preloaded agent worker and lazy or consolidated writer
startup before weakening any existing isolation check.

Archived exact-release evidence:

```text
~/.local/share/pi-kernel-lab/guest-manifest/startup-latency-exact-acceptance-20260805.tar.zst
sha256:5c44101b61ca33662468c052ceaf421eb21c570a80e9a91627706d1d3ffc48aa
```

## Workspace strategy: snapshot the closest ancestor subvolume

### Core rule

For every project, find the closest Btrfs subvolume that contains the canonical
project root and snapshot that subvolume directly. Record the project's
relative path inside the snapshot and expose only that subtree to workers.

Example:

```text
live ancestor:       /home
live project:        /home/aussetg/src/example
project prefix:      aussetg/src/example

Q physical root:     snapshot of /home
reader view:         Q/aussetg/src/example
W physical root:     writable snapshot of Q
writer view:         W/aussetg/src/example
```

The complete ancestor exists as a physical snapshot, but the writer, provider,
command services, and agent services receive only the project-relative view.
No worker receives the ancestor root.

On the current host:

- this repository's closest ancestor is `/home`, mounted from `@home`;
- projects below `~/Projects` use `~/Projects`, mounted from `@Projects`;
- `@home` and `@Projects` are on different Btrfs filesystems.

### Finding the ancestor

Resolve the ancestor without walking project contents:

1. Canonicalize the project root with descriptor-safe path resolution.
2. Read its mount ID and Btrfs subvolume ID with `statx`.
3. Walk parent descriptors until the subvolume or mount identity changes.
4. The child immediately below that change is the closest containing
   subvolume root.
5. Record the filesystem UUID, metadata UUID, subvolume UUID/ID, mount ID,
   canonical ancestor path, and project-relative prefix.

This work scales with path depth, not file count.

The privileged side derives and validates the ancestor. The caller continues
to submit only a run ID and controls no privileged path.

`pi-kernel-lab` confirmed that UID 1000 cannot snapshot the root-owned `@home`
subvolume even when it owns the destination. Root can create the read-only Q
snapshot in constant time, and both read-only Q and writable W correctly
exclude the nested workflow store. Therefore ordinary-directory ancestor
capture must be a physical-operation broker request. It cannot remain in the
unprivileged run materializer.

### Per-filesystem snapshot storage

A Btrfs snapshot must be created on the same filesystem as its source.
Therefore the single store under `~/.pi` cannot hold snapshots for projects on
every Btrfs filesystem.

Create one hidden workflow storage subvolume per source filesystem. Candidate
locations on this host are:

```text
/home/.pi-workflow-store
/home/aussetg/Projects/.pi-workflow-store
```

The store itself must be a nested subvolume. Ancestor snapshots then contain
only its subvolume boundary, not recursively copied workflow snapshots.

The broker derives the store from the admitted filesystem and fixed local
configuration. A workflow invocation cannot select it.

### Fresh Q for every run

Snapshot the live ancestor afresh for every run. This has several benefits:

- manual changes made between workflow runs are included automatically;
- Q is an atomic view of the live project at launch;
- source capture remains O(1);
- the next run does not depend on a stale accepted F containing old ancestor
  siblings;
- conflicts remain changes made to the live project after Q.

The accepted F remains settlement evidence for the current transition, not the
source of the next run when ancestor fallback is used.

If a project is itself a dedicated subvolume, the same algorithm naturally
chooses it as the closest ancestor. No special fast path is required.

### Q, W, P, C, and F

All physical objects are snapshots of the chosen ancestor:

- Q: fresh read-only snapshot of the live ancestor;
- W: writable snapshot of Q;
- P: read-only snapshot of frozen W;
- C: writable candidate snapshot from Q;
- F: read-only final snapshot from C.

Only the project-relative subtree is exposed or interpreted as workflow
content. Btrfs snapshot creation remains effectively independent of ancestor
size.

### Namespace and inventory confinement

Every semantic workflow path is relative to the project prefix, never the
physical ancestor root.

Physical inventory may report ancestor-relative paths. It must:

1. reject every changed path outside the exact project prefix;
2. strip the prefix before producing semantic inventory;
3. reject attempts to rename into or out of the prefix;
4. validate changed file types, links, metadata, and size;
5. apply only selected project-relative paths.

The writer and all command services are mounted at the project subtree, which
prevents ordinary process traversal into ancestor siblings.

## Eliminate complete source-tree admission

O(1) source capture is incompatible with proving properties of every source
entry before launch. Move validation to the boundaries where content is used.

Required controls:

- descriptor-confined tool access using `openat2`;
- a mount namespace that exposes only the project subtree;
- no host-path fallback for commands;
- exact validation of every changed path in Q → P;
- rejection of changes outside the project prefix;
- rejection of unsupported changed file types;
- limits on changed entry count, changed bytes, command output, and artifacts;
- exact revalidation of selected paths during projection and live apply.

Unchanged source content is opaque snapshot content. It does not need a
complete launch-time manifest.

## Nested subvolumes

Btrfs snapshots do not recursively snapshot nested subvolumes.

The closest-ancestor rule handles a project located inside a mounted
subvolume, but a nested subvolume below the project appears as an empty
boundary in Q.

Initial policy:

1. Ordinary content comes from the closest-ancestor snapshot.
2. Undeclared nested subvolumes are unavailable and produce a clear error when
   required by the workflow.
3. A required nested subvolume must be declared as an auxiliary root.
4. Each auxiliary root gets its own closest-ancestor snapshot and project
   prefix.
5. The runtime grafts the resulting view at its declared semantic path.

This scales with filesystem-boundary count rather than file count. Do not add a
recursive file-copy fallback.

## Snapshot retention

Ancestor snapshots can pin old extents for unrelated files. This is an
operational storage concern even though the contents are not secret from the
parent session.

For closest-ancestor fallback:

- retain Q/W/P/C/F while a run is active, paused, recoverable, or unsettled;
- after terminal settlement, retain canonical receipts, changed-path
  inventory, settlement evidence, and required selected file evidence;
- delete large ancestor snapshots once they are no longer needed for recovery;
- do not use a retained ancestor F as the source of the next run.

For a project that is its own dedicated subvolume, longer Q/F retention can be
considered because it pins only project data.

Recovery and evidence contracts must be revised before deleting snapshots.
Terminal cleanup must remain explicit and verifiable.

## Privileged admission strategy

### Stop per-launch dependency hashing

Perform complete release validation during installation:

1. Build the exact release and dependency inventory.
2. Validate every artifact before installation.
3. Install under root ownership with no group/world write access.
4. Write a small root-owned canonical release attestation.
5. Restart any process that caches release identity.

Per launch, check only:

- fixed release path;
- expected release hash;
- release root and attestation ownership;
- non-writable path custody;
- attestation format and identity;
- exact run binding.

Do not walk or hash the dependency tree during launch. Do not perform a second
complete release verification in the coordinator.

### Reduce release file count

Bundle the Node runtime and dependencies into one or a few immutable artifacts
instead of installing approximately 20,000 dependency files.

Select and implement a sealing mechanism after evaluating, in order:

1. a self-contained JavaScript runtime bundle;
2. `fs-verity` sealing for the resulting large regular artifacts;
3. a read-only SquashFS/EROFS image;
4. a read-only Btrfs release subvolume with an install-time attestation.

The selected mechanism must work with dynamic imports used by the coordinator
and agent runtime. Test it in `pi-kernel-lab` before changing the host
installation.

Root ownership plus install-time validation can be used while the sealed
artifact is being built, but it is not the final state. The installed release
must ultimately be represented by a small, independently sealed identity.
Sealing work must not delay removal of the per-launch O(number of dependency
files) scan.

### Keep small run-specific validation

Privileged admission must still validate run-specific authority:

- exact run ID;
- UID/GID 1000 socket peer;
- fixed run root and database inode;
- proposal-native built-in workflow ID;
- canonical small invocation/context records;
- fixed project and ancestor binding;
- current test/production admission mode;
- root-owned durable binding.

These records are small and should not scale with project or release size.
SQLite integrity validation of a newly created small run database can remain
until measurement shows that it matters.

### Persistent broker and direct systemd control

First remove dependency hashing and duplicate verification. Measure again.
Then replace the per-request launcher with a persistent broker regardless of
the intermediate timing result. The measurement determines how much latency
the broker removes; it does not determine whether the broker is in scope.

- replace per-request Node launcher startup with a narrow persistent launch
  and physical-operation broker;
- validate and cache immutable release identity at broker startup;
- restart the broker on release installation;
- retain the exact run-ID-only socket protocol and `SO_PEERCRED` gate;
- call systemd through D-Bus instead of spawning `systemd-run` and
  `systemctl`;
- keep the broker networkless and expose only fixed project-registration,
  snapshot, idmap, writer, inventory, projection, apply, recovery, and cleanup
  operations.

## Root-role reduction is required

The final boundary keeps the semantic coordinator and run database at UID 1000
and gives root only the fixed persistent physical-operation broker.

Broker operations:

- register a project/ancestor binding;
- create or delete a snapshot;
- create an idmapped view;
- launch or stop the writer;
- collect Q → P inventory;
- publish C/F;
- apply selected paths.

The broker derives every path and identity from a root-owned project
registration plus an exact run ID. Callers do not select executable paths,
systemd properties, identities, mounts, or arbitrary broker operations.

This removes semantic workflow execution from root, reduces admission to small
fixed records, and makes the durable privilege boundary easier to review. It
is part of completion, even though earlier changes can deliver most of the
latency reduction before the boundary move is finished.

## Implementation order

1. Add monotonic timing measurements for each pre-agent stage.
2. Implement descriptor-safe closest-ancestor discovery.
3. Move complete release verification to installation.
4. Remove duplicate coordinator release verification.
5. Bundle dependencies and seal the installed release identity.
6. Introduce the persistent privileged physical-operation broker.
7. Move the semantic coordinator and run database back to UID 1000.
8. Add per-filesystem nested workflow stores through the broker.
9. Create fresh Q by asking the broker to snapshot the ancestor.
10. Expose only the project-relative Q/W subtree.
11. Prefix-confine inventory, projection, and apply.
12. Define nested-subvolume auxiliary-root behavior.
13. Replace durable ancestor-snapshot retention with bounded terminal evidence.
14. Replace `systemd-run` and `systemctl` subprocesses with direct systemd
    D-Bus calls from the broker.
15. Re-measure warm and cold interactive startup.

## Acceptance criteria

Workspace:

- no launch-time operation walks all project files;
- no launch-time operation hashes all project files;
- Q creation remains below 100 ms for both tiny and million-file ancestor
  subvolumes;
- W/P/C/F creation remains below 100 ms each;
- workers cannot access ancestor siblings through their mount namespace;
- any physical mutation outside the project prefix fails settlement;
- manual live changes before launch appear in the fresh Q;
- manual live changes after Q remain conflict-protected;
- nested-subvolume behavior is deterministic and explicit;
- all ephemeral ancestor snapshots are removed after terminal cleanup.

Admission:

- no launch-time operation walks all release dependencies;
- the release is validated completely at installation;
- per-launch release validation is independent of dependency file count;
- privileged admission is below 100 ms warm and below 250 ms cold;
- the exact run-ID-only protocol and UID/GID 1000 peer gate remain intact;
- semantic workflow execution does not run as root;
- the persistent root broker exposes only the fixed reviewed physical
  operations;
- systemd transient units are created through reviewed direct D-Bus calls;
- production admission remains disabled until separately reviewed.

End to end:

- a warm proposal workflow reaches an agent-ready writer workspace in less
  than 500 ms;
- the desired steady-state target is below 300 ms;
- performance tests include an ordinary directory under `@home`, a project
  under `@Projects`, a dedicated project subvolume, and declared nested
  auxiliary subvolumes.
