# Security boundary

## Admission status

Production admission is closed:

```text
productionAdmission: false
testAdmission: disposable-host
```

No implementation or disposable-host result in this repository is a
production security approval.

## Threat model

Workflow source, prompts, model output, project files, filenames, extension
output, command output, and web content are untrusted semantic input.

The runtime must prevent them from:

- selecting privileged paths, identities, executables, mounts, or units;
- reaching live project state before settlement;
- reaching credentials, host home, D-Bus, systemd sockets, or privileged
  broker sockets;
- changing immutable evidence;
- escaping the project prefix or admitted auxiliary roots;
- retaining descendants across checkpoint capture;
- smuggling evidence into the applied projection; or
- overwriting concurrent live-project changes.

## Privileged request boundary

The external privileged request is one of:

```text
launch-v1 flow_<32 lowercase hex>
storage-v1 flow_<32 lowercase hex>
delete-v1 flow_<32 lowercase hex>
```

`launch-v1` starts a coordinator whose reviewed capabilities require a
private project workspace. Read agents receive workspace authority; write
agents additionally receive automatic settlement authority. Workflow names
and namespaces do not grant either authority. `storage-v1`
probes existing quota support and creates an ordinary run's immutable launch
snapshot before its user coordinator starts. When traditional qgroups are
already enabled, root also creates and binds the run quota. It never enables
filesystem quotas. For coordinator snapshots, the broker accepts an omitted
run qgroup only after a read-only kernel check confirms that qgroups are
disabled on the descriptor-bound filesystem. `delete-v1` accepts only an
inactive terminal proposal run with durable terminal-cleanup evidence.
Successful runs retain S until deletion. Failed and stopped runs instead
record a root-owned cleanup intent, retire their complete discovered object
closure, and remove run qgroups before deletion. The user-side deletion
challenge and replay-reference check still apply. The caller cannot add
fields.
Root reconstructs all paths and policy from sealed release data, the exact
invocation snapshot, durable run authority, and fixed host configuration.
For built-ins, it also requires the matching sealed release review. For
`user:` and trusted `project:` definitions, it repeats the bounded static
source review and binds the resulting capability set and snapshot hash before
source capture.

SQLite records quota observations at admission, mutation, checkpoint,
exhaustion, and cleanup. Exhaustion is monotonic. Physical retirement records
member retirement before a qgroup can reach `removed`; interrupted removal
resumes from `cleanup-pending`.

Root performs only fixed review and structural operations:

- bounded static workflow source review and authority binding;
- source capture;
- workspace derivation;
- read-only snapshots;
- fixed-path mounts;
- projection and publication;
- live conflict checks;
- rollback and retirement; and
- systemd service control.

Root never invokes workflow `run()` code or model-selected shell commands.
Static review parses workflow source as data; semantic execution later occurs
as the unprivileged storage identity.

## Agent isolation

Agent services:

- run as UID/GID 1000;
- use an empty capability and ambient-capability set;
- use `NoNewPrivileges=yes`;
- have private PID, IPC, device, temporary, keyring, and mount views;
- receive resource, task, output, time, and storage bounds;
- receive only fixed `/workspace`, `/evidence`, and `/outputs` mounts;
- cannot access Btrfs or mount control interfaces; and
- run with normal JIT support.

The worker can write only `/evidence/current/notes` inside the evidence
plane. After the service is quiescent, the coordinator materializes and
hashes the transcript, durable tool receipts, activities, resource
observations, output, handoff, artifacts, notes, and checkpoint into one
canonical boundary. Later workers receive verified copies and immutable
checkpoint mounts. Joined lane mounts bind the lane terminal key and success,
failure, or cancellation outcome; failed lane state remains observational.
The handoff row commits the boundary hash before semantic agent completion
can advance.

`MemoryDenyWriteExecute=yes` remains appropriate for narrow non-JIT inventory
and publisher helpers. It is intentionally absent from coding agent services.

UID/GID 2000 belongs only to short-lived collector and publisher helpers.
There is no writer service, writer launcher, writer command protocol, or
writer supervisor.

## Tools

Writable agents use Pi's native filesystem tools and Bash inside isolated W.
The coordinator mediates only bounded network operations and durable terminal
tools.

The reserved extension tool set includes workflow control and terminal tool
names. `workflow` and `workflow_draft` are never available inside workers.
Extensions that register reserved tools are rejected from the worker session.

## Credentials and resources

Routes and model identities are admitted before launch. Every profile selects
an explicit extension set. Launch preparation copies only that source,
supported assets, and its closed package dependency tree into a deterministic
content-addressed capsule. Symlinks, hard links, special files, escapes,
unresolved imports, non-literal module loading, excessive trees, and ambient
package discovery fail closed. The capsule contains credential-blind model
metadata and is mounted read-only at `/runtime/capsule`.

The worker uses in-memory Pi settings, a capsule-local `modelsPath`, exact capsule
entrypoints, and no project, user, package, skill, prompt, theme, or context
discovery. Extension load errors are fatal.

After protocol authentication, the coordinator sends only the pinned
provider's credential once. The worker stores it in memory. OAuth refresh uses
an authenticated provider-scoped compare-and-swap message to the coordinator.
No `auth.json`, `models.json`, API-key environment variable, or credential
command is mounted or copied into the worker.

The sealed worker bundle contains a static Pi virtual-module table, including
TypeBox aliases. Extension loading forces `tryNative: false` in sealed runtime
mode. The build realpath-checks and patches the exact pinned Pi loader, then
probes the emitted worker for virtual imports and `tryNative: false`. The
virtual-module and resource-policy hashes are part of the release manifest.
The agent unit uses `ProtectHome=yes`, a private PID namespace, a reduced
`/proc`, and fixed `/workspace`, `/evidence`, `/outputs`, `/state`,
`/runtime/capsule`, and `/run/pi-workflow/agent.sock` paths. It does not mount
the host Pi directory or release/package roots.

## Filesystem authority

Only W is writable project state visible to an agent. Q, checkpoints, P, F,
and incoming evidence workspaces are immutable. C is a temporary host-owned
writable projection used to construct and verify immutable F; agents never
receive it.

Physical objects are stored outside the user workflow-state directory. The
broker derives the fixed `<Btrfs mount root>/.pi-workflow-store` path for each
participating filesystem and creates it as a root-owned nested subvolume with
mode `0711`. The caller cannot choose this path. Project snapshots contain
only the nested-subvolume boundary, while worker mount namespaces omit the
store entirely. Run cleanup can retire children, but the shared store remains
reserved for reuse.

Btrfs operations validate filesystem UUID, metadata UUID, subvolume UUID,
parent UUID, read-only state, device/inode custody, deterministic object name,
and expected lineage. Unknown or nested subvolumes fail closed.

Project-prefix confinement and auxiliary-root lineage are validated at every
physical stage.

## Git

`.git` is mounted read-only and Git optional locks are disabled. Repository
inspection must not alter P. Protected-path inventory also excludes Git
metadata from projection.

## Process absence

A checkpoint cannot be captured until the worker service has exited and the
service cgroup is inactive and empty. Verification repeats process-absence
checks before F can authorize application.

## Automatic settlement

Workflow source cannot select or settle changes. The host:

1. captures immutable P;
2. inventories exact Q→P state;
3. selects every non-protected change with one fixed host policy;
4. projects C and immutable F;
5. verifies F;
6. commits settlement only when all exact evidence passes; and
7. applies with exact live conflict checks.

An empty run is a no-op only when Q and P are exactly equal. Application never
silently overwrites paths changed in the live project since Q.

## Recovery

SQLite is authoritative. D-Bus and filesystem notifications only wake
recovery. Deterministic workspace identities let the coordinator reconstruct
forks and checkpoints before capture and cleanup.

Recovery fails closed on semantic drift, missing receipts, changed immutable
objects, active descendants, unknown mounts, foreign subvolumes, or incomplete
settlement.

## Production review blockers

At minimum, a production review must separately approve:

- the selective extension/settings capsule and credential transport;
- complete workspace-graph persistence and compaction recovery;
- quotas for large and adversarial filesystems;
- native broker and systemd policy;
- OAuth refresh and Luna routing;
- extension loading without installed release `node_modules`;
- conflict, rollback, replay, and cleanup integrations; and
- warm, cold, interrupted, and hostile disposable-host tests.

Disposable-host release-boundary acceptance has proved the current test
admission path: exact fs-verity measurement and attestation, capsule-only
virtual modules and package loading, owner-controlled one-provider credential
delivery and OAuth compare-and-swap refresh, restart recovery, exact stale-file
projection, hostile installer rejection, and fs-verity startup rejection. This
evidence does not change `productionAdmission: false` or replace the separate
security review above.
