# Security boundary

## Admission status

Production admission is closed:

```text
productionAdmission: false
testAdmission: disposable-host
```

No implementation or disposable-host result in this repository is a
production security approval.

### Installed privileged helpers

`install-privileged-boundary.mjs` installs exactly these launcher files under
`/usr/lib/pi-workflows/launcher`, each with a live caller:

| File | Caller |
|---|---|
| `workflow-privileged-launcher` | `pi-workflow-privileged-launch.service`; serves `launch-v1`, `stop-v1`, `reconcile-v1` and `storage-v1` and starts `privileged-launcher-entry.js`. |
| `workflow-systemd-manager-worker` | The privileged launcher: inspects, stops and starts the transient private owner unit (`launch-private`). |
| `workflow-physical-broker` | `pi-workflow-physical-broker.service`; serves ordinary storage admission inside the privileged launcher. |
| `workflow-btrfs-quota-client` | Run quota requests (`ensure`, `inspect`, `inspect-member`, `remove`) to the physical broker. |
| `workflow-btrfs-helper-worker` | The physical broker's only exec worker (`exec-v1 btrfs`). |

The private owner runs its other programs (`workflow-private-*`,
`workflow-btrfs-helper`, `workflow-host-inference`) directly from the sealed,
fs-verity-protected release; they are not installed in the launcher directory.
`source-audit.mjs` refuses any `src` module that no live entry point reaches.

### Generic physical transport

The physical socket is root:root mode 0600. Native peer validation
independently requires UID/GID 0; an ordinary or private coordinator name
grants no physical permission. The grammar is run quota requests plus one
fixed, installed Btrfs worker. Root custody owners remain responsible for
deriving exact admitted objects and operations.

Each request has a monotonic 300-second outer deadline covering receive,
dispatch, output and worker wait. Peer disconnect cancels it. A held pidfd
and a private process group bind direct worker lifetime; a subreaper drains
descendants on failure and success. SIGKILL is not proof of kernel-I/O task
absence: failed drain is explicitly reported as pending containment. The
guard does not retire storage.

Older systemd command, verification and measurement programs hide home
directories and deny socket creation, socket pairs and connection syscalls.
Disposable scratch HOME remains under `/run`. Programs and dependencies must
be accessible outside the hidden home tree. This policy has a new command
executor protocol identity; old descriptors are not equivalent.

### Current private SDK path

The connected private path supports read/write agents under independent held
scope leases, including concurrent nested branches. Every SDK process starts
with a read-only project mount. Original
admission selects one access grant while the entire group is frozen; only the
native owner can make its exact private W mount writable. Checkpoints require
whole-group drain and bind that grant. SDK/control processes use isolated
UID/GID 2000; credentials remain in a separate UID-1000 process.
Project roots and incoming snapshots retain their imported permission bits,
including ordinary `0755` directories. Their issued descriptors must still
identify the same storage-owned inode with owner read/traverse access and no
special mode bits. Incoming snapshots must also be immutable Btrfs roots.
Execution, state, evidence-storage, inputs and capsule directories instead
require exact private `0700` permissions. The enclosing root-controlled
ancestry and per-worker mounts, not a forced project-root mode, isolate scopes.

Mailbox waits sleep on inotify instead of polling, so the private worker
filter admits `inotify_init1`, `inotify_add_watch` and `inotify_rm_watch`.
A watch needs read access to the watched inode and reports only entry names
below it; fanotify stays denied.

The semantic coordinator owns private SQLite. SDKs have separate state,
protocol and output views, with no execution database or sibling workspace.
Scope-local completion does not suspend unrelated lanes. Forks leave the parent
dormant; joins resume that same unchanged W without merging. Committed handoffs
remain first-class evidence, including successful producers inside failed joins.
Full predecessor and terminal-lane filesystems are separately mounted read-only
at advertised paths, not filtered to committed files. Root binds each mount to
its held producer or terminal scope.

Opaque inference bytes receive an issuer-selected role/kind/lane prefix. The
separate unprivileged host process checks role and kind against original
admission before using a route or research tool. A worker cannot borrow another
admitted role's model or route research through inference. The lane keys that
agent's provider prompt cache: the host derives the key from the run and the
lane, so a worker cannot choose it. All lanes share the same durable budgets.
See [private concurrent scopes](tests/lab/PRIVATE-CONCURRENT-SCOPES.md).

Inference failure metadata uses a closed stage/reason vocabulary, a bounded
request ordinal, an observed numeric HTTP status and allowlisted system/provider
codes. The journal and opaque worker reply retain the same safe diagnostic.
Wire diagnostics with extra or invalid fields are rejected as a whole. Raw
exceptions (including their causes), provider error text, headers, bodies, URLs
and credentials do not become diagnostics or public run summaries. HTTP redirects
are observed without following them. Diagnostic metadata grants no authority.

### Private commands and experiments

Original admission selects command programs, whole-token arguments, environment,
effects and limits. Project-path arguments are anchored to `/workspace`, even
when launch cwd is nested. Each command exclusively leases its scope and gets
an isolated native process tree. Temporary changes are captured separately;
they never modify parent W. A run-held output allowance is reserved before
launch; unused bytes are refunded only after inspecting drained streams.

Measurements require a caller-bound admitted evaluator use, policy, sampling
and write paths. Comparable measurements require a declared Node `.mjs`
evaluator bundle with all its relative-import dependencies. The owner copies
the declared files from immutable Q and mounts them separately at
`/inputs/evaluator`; candidate write paths cannot overlap those resources.
The entry is project-root-relative even when the subject cwd is nested.
Undeclared relative imports fail instead of falling back to candidate files.
Candidate code deliberately opened or executed by the trusted evaluator is
subject input, not a trusted dependency or an independent correctness oracle.
Node injection environment variables refuse.

Evidence includes bundle byte hashes, the actual Node executable/ELF library
hashes and the complete pacman installed-package metadata identity. The owner
checks that runtime identity before and after every sample; an update invalidates
the series. A check re-hashes only when the inode, size, mtime or ctime of an
input, the package directory or `/etc/ld.so.cache` changed. This does not freeze an administrator's concurrent change-and-restore
or infer undeclared external system dependencies. Trusted evaluator code must
use Node builtins and its declared bundle for evaluation, with candidate code
explicitly treated as subject input. The older unbundled measurement adapter
refuses execution and restoration.

Every sample gets a fresh read-only namespace and scratch
state. CPU affinity and cgroup limits are selected before launch. A separate
parser consumes raw sample evidence only after all sample groups drain.
Raw sample state and outputs are outside the coordinator's mounts; only
post-parser copies are exported. Complete bounded Q/candidate inspection
checks write scope, rather than trusting a writer's changed-file list.

Pending measurements block further writes until experiment disposition.
Rejection restores from the still-held best descriptor, not a submitted path,
checkpoint hash or SQLite physical record. Semantic measurement associations
and experiment receipts authorize neither reconstruction nor proposal
acceptance. Interrupted command/measurement/rollback work retains its objects
and refuses automatic relaunch. See
[private commands and optimization](tests/lab/PRIVATE-COMMANDS-OPTIMIZATION.md).

Writer output is not workflow success: it reports a non-retryable settlement
wait. Public admission databases remain unchanged; no captured tree authorizes
acceptance, application or retirement. See
[private writable agents](tests/lab/PRIVATE-WRITERS.md) for the tested boundary
and remaining limits.

Private settlement uses one root-held journal with a writer lane per project
root, taken only for settlement, after authored work has drained. An executing
or accepted row blocks writers whose root equals, contains or lies inside its
own; unrelated projects are not blocked. The owner holds a per-run descriptor
lease while its row is in the lane. A writer that finds the lease free knows the
owner is gone: an executing row then becomes `abandoned` evidence, because
nothing was accepted, while an accepted row keeps its lane until relaunching its
run lets recovery finish application. Failure or cancellation during settlement
abandons the executing row. Applied, rejected, conflicted and abandoned rows are
evidence and block nothing. Accepted predecessor chains remain per project.
Older partitioned settlement journals, legacy source receipts and journals from
before per-project lanes refuse admission instead of being ignored; they
require reconciliation or a deliberate store rebuild. The host-wide issued
identity lease still runs one private owner at a time.

Ordinary storage admission now holds the run directory and input database
descriptors across validation and handoff. Its working SQLite database remains
under root-controlled binding storage, including after interruption. Publication
creates a new output inode through the held directory; ownership restoration
never resolves the caller's run pathname again. Database copies use 64 KiB
buffers and reject inputs above 256 MiB.

Successful ordinary admission seals the closed private SQLite image,
workflow/project binding and release hash after public output publication and
directory release, while retaining the admission lease. The seal marks the
admission complete: it cannot reenter the storage-admission route. Failed
pre-seal work can still use that route's bounded retry.

The separate lab `writer-epoch` prototype tests a closed native workload, not
an installed agent launcher. A minimal root supervisor enters a private mount
namespace before opening W/view descriptors, then creates the writer directly
in a root-owned cgroup with kernel-issued pidfd and private PID/network/IPC
namespaces. The writer chroots into its restricted view, clears supplementary
groups and all capability masks, drops to UID/GID 2000, disables dumpability,
sets no-new-privileges and quarantines inherited descriptors before release.
Its deliberately small default-deny syscall profile permits the test's fork,
writable file descriptor and shared mapping, but no execution, sockets,
descriptor transfer or namespace/privilege changes. It is not a Node policy.

The experiment observes actual cgroup freeze acknowledgement and population
drain. The supervisor's death signal is installed after credential changes;
an inherited self-acquired parent pidfd closes the early-death setup race.
The trusted supervisor shares the private mount namespace but remains outside
the writer cgroup. All such observations are scoped to this closed fixture:
no production checkpoint authorization, durable worker issuance, general
all-writer proof, asynchronous-I/O coverage or automatic recovery is implied.
Do not fork a semantic worker from a root process containing private lifecycle
state merely because this minimal native bootstrap can safely drop privilege.

The lab-only `writer-exec` successor tests actual native/Node exec and an
idmapped W view. Pre-exec dumpability is not an access boundary after exec:
the plain-namespace comparison permits a same-UID outsider to write through
procfs. A separate worker user namespace created by root, with its owner UID
verified as zero, adds the commoncap ptrace-access boundary even when exec
sets dumpability to one. Creating that namespace as the ordinary worker
would not establish the same boundary.

The view maps filesystem UID/GID 1000 to worker UID/GID 2000 without changing
stored ownership; the execution user namespace is separate from the mount's
ID-mapping namespace. The small Node fixture permits filtered thread/fork
creation and exec, plus the FIONBIO ioctl needed for libuv pipe stdio. It does
not permit arbitrary ioctls, sockets or descriptor transfer. Its runtime
binds and syscall list are not an admitted release or a general agent policy.
Private issuance, actual privileged-workspace admission, provider/tool
communication, partial-launch recovery and checkpoint capture remain separate.

`workspace-intake.ts` adds a separate root-private input stage for queued
`read-project` runs using the actual ancestor-source binding format. It keeps
the ordinary admission guard unchanged, rejects imported physical accounting,
copies bounded held inputs, and re-reviews only private invocation/context
copies. The receipt says `storage-unadmitted`: it is neither an ordinary
admission seal nor worker permission. Every previous attempt requires explicit
recovery, including an empty directory or a completed-but-unreturned input.

The ancestor binding is not the worker's accessible root. Intake records the
project-relative path without snapshotting or exposing that ancestor. Creating
project-only, root-private Q/W, preserving clean-import policy, accounting
quotas and binding live worker issuance still require implementation. Public
proposal SQLite, evidence, static resources and worker capsules are not made
authoritative by this input receipt. There is no installed intake caller.

This is a database-custody correction, not complete physical authorization.
Physical operations still need root-issued run/object/operation authority,
and their pathname custody needs further work. The private admission database
is retained for exact queued-run retries; automatic collection of abandoned
admission copies and installed end-to-end recovery are not yet validated.

Store-directory helpers now require root-controlled ancestry and verify
existing entries without changing their owner or mode. Only a newly created,
held directory can receive metadata changes. An incomplete creation whose
metadata does not match is retained and requires explicit recovery; it is not
silently adopted on retry. The native store-creation operation separately
requires a root-controlled parent descriptor before creating a subvolume.
These checks do not supply the missing run/object/operation authorization.

Ordinary admission's quota and launch-snapshot operations now borrow held
source and trees descriptors. The root owner binds them to its private
database and durable object-custody intent. Initial imported snapshot/quota
state and nonempty trees are refused, not treated as root-issued permission.
The source must be storage-owned and match the bound Btrfs authority. Only the
queued run's reserved immutable launch action and, for `read-project` runs,
its derived Q → W action can be published by this path. Root determines the
workspace ID, source and scope owner from its private database. The ordinary
coordinator only opens an already-committed W; it no longer creates that object.
Logical catalog paths never become descriptor locators.

Routing distinction: the lower-level broker contains the Q → W admission
implementation, but the public ordinary admission guard rejects `read-project`
runs. Those runs have privileged workspace authority and use the private route.

Trees remain root-owned after failed physical admission, including an
interrupted snapshot whose completion receipt is missing. Exact retry can
receipt an existing target; a pending launch without a target remains refused
rather than recapturing later live contents. Successful admission releases the
held trees directory only after durable physical/accounting records exist.
Kernel `flock` leases serialize the private database/handoff and separately
the held trees open file description. The latter is borrowed by physical
children, including descriptor transfer, so those duplicates retain the lock
after the root caller dies. Contention refuses immediately; no stale PID file
is deleted or adopted. Leases coordinate these admission paths, not arbitrary
native callers. They are not process-absence or cancellation evidence.
Missing interrupted W targets also require explicit reconciliation.

Installed end-to-end recovery remains unvalidated. Same-UID workspace isolation
is a separate unresolved obligation.

## Threat model

Workflow source, prompts, model output, project files, filenames, extension
output, command output, and web content are untrusted semantic input.

The runtime must prevent them from:

- selecting privileged paths, identities, executables, mounts, or units;
- reaching live project state before settlement;
- reaching credentials, host home, D-Bus, systemd sockets, or privileged
  broker sockets;
- changing immutable evidence;
- escaping the project prefix;
- retaining descendants across checkpoint capture;
- smuggling evidence into the applied projection; or
- overwriting concurrent live-project changes.

## Privileged request boundary

The external privileged request is one of:

```text
launch-v1 flow_<32 lowercase hex>
storage-v1 flow_<32 lowercase hex>
stop-v1 flow_<32 lowercase hex>
reconcile-v1 flow_<32 lowercase hex>
```

`stop-v1` addresses only the exact live private unit of that run and returns
`stop-requested` or `not-active`. The unit runs with `KillMode=mixed`: systemd
delivers SIGTERM to the root owner alone. The owner answers authored control's
single `stop-wait` request; control commits `stopped` in its private database
and the owner drains every issued group itself. The request carries no reason,
signal or target beyond the run ID. A second SIGTERM aborts the owner, which
still drains its groups before exit.

Stop is bounded (`TimeoutStopSec=1min`, `SendSIGKILL=yes`). A worker blocked
in the kernel (NFS, FUSE, a stuck ioctl) ignores SIGKILL and keeps the owner
draining. After 30 seconds the owner publishes `wedged.json` (cgroup, pid,
state, wait channel) in the run presentation. One minute after the stop
request systemd SIGKILLs the owner tree; after two more timeouts it fails the
unit with only the stuck tasks left (measured on systemd 261 with a task
blocked on a suspended device-mapper target). The identity and intake leases
are flocks on descriptions that only the owner tree holds (workers close every
inherited descriptor before `execve`), so they end with it. Nothing treats
that as absence: the failed unit stays loaded while its cgroup is populated,
so no new owner of that run can start, and every absence check of another run
refuses while an issued task survives. Once the tasks exit, systemd removes
the unit and its cgroup tree.

`reconcile-v1` concludes a private run whose unit is inactive and whose
presentation has no terminal record; it returns `reconcile-started`,
`already-active` or `already-terminal`, or rejects `run-not-admitted`. Under
the intake lease root records `reconcile.json` once, then starts the same
run-ID owner as `launch-v1`. That owner delivers a committed result or
finishes a settlement from its committed bundle, as before. Only with the
request may it conclude a run that has neither: it checks absence, seals
scratch and commits `failed` with `interrupted-private-execution`. The
settlement bundle commits before acceptance, so such a run never touched the
live project. A run that ended before workspace admission had no issued
worker; it is delivered as interrupted with the request time as its end.

`launch-v1` starts the private owner for a run whose reviewed capabilities
require a private project workspace. Read agents receive workspace authority; write
agents additionally receive automatic settlement authority. Workflow names
and namespaces do not grant either authority. `storage-v1`
probes existing quota support and creates an ordinary run's immutable launch
snapshot before its user coordinator starts. When traditional qgroups are
already enabled, root also creates and binds the run quota. It never enables
filesystem quotas. The user coordinator holds no physical authority: it
re-inspects the binding and launch object with the unprivileged
`workflow-btrfs-helper` (read-only Btrfs ioctls), refuses unfinished
admission, and never connects to the physical socket. For launch snapshots, the broker accepts an omitted
run qgroup only after a read-only kernel check confirms that qgroups are
disabled on the descriptor-bound filesystem. There is no deletion request:
retained objects and quotas stay until an operator removes them. The caller
cannot add fields.
Root reconstructs all paths and policy from sealed release data, the exact
invocation snapshot, durable run authority, and fixed host configuration.
For built-ins, it also requires the matching sealed release review. For
`user:` and trusted `project:` definitions, it repeats the bounded static
source review and binds the resulting capability set and snapshot hash before
source capture.

Root records ordinary-run quota observations in SQLite at admission. The
coordinator only checks that the recorded quota member is its launch object.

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

- run as UID/GID 2000, through idmapped views of files stored as UID/GID 1000;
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

`MemoryDenyWriteExecute=yes` is intentionally absent from coding agent services.

UID/GID 2000 is the isolated identity of private SDK, control and command
workers. There is no writer service, writer launcher, writer command protocol,
or writer supervisor.

## Tools

Writable agents use Pi's native filesystem tools and Bash inside isolated W.
The coordinator mediates only bounded network operations and durable terminal
tools.

`workflow` and `workflow_draft` are never available inside workers.
Worker extension code is unsupported, including explicitly trusted selections.

## Credentials and resources

Routes and model identities are admitted before launch. Capsules contain only
one model configuration and its manifest; nonempty extension selections and
executable capsule inventories refuse. Public endpoint identity permits only
standard API prefixes, without userinfo, query strings or fragments. Compatibility
settings are fixed booleans or enums, never arbitrary routing or payload objects.
The capsule is mounted read-only at `/runtime/capsule`.

The worker uses in-memory Pi settings and model stores, `modelsPath: null`,
and no project, user, package, extension, skill, prompt, theme, or context discovery.
An unexpected loaded extension is fatal.

SDK execution requires the credential-free inference function and tool
protocol issued by the private owner. Provider authentication stays outside
the worker. The protocol has no credential delivery or refresh messages, and
the worker has no credentialed runtime or configuration-only CLI. SDK and
provider retries are disabled. Automatic compaction runs through the same
budgeted transport. Missing authority refuses execution.

The sealed worker bundle still contains the SDK's static Pi virtual-module
table and loader confinement checks; they do not authorize extension execution.
The virtual-module and resource-policy hashes are part of the release manifest.
The SDK expects fixed `/workspace`, `/evidence`, `/outputs`, `/state`,
`/runtime/capsule`, and `/run/pi-workflow/agent.sock` paths. The old systemd SDK
launcher is removed. Connecting these filesystem needs to the private worker
owner remains incomplete; the prepared coordinator refuses agent execution.
The module contract alone does not establish process confinement.

## Filesystem authority

Only W is writable project state visible to an agent. Q, checkpoints, P, F,
and incoming evidence workspaces are immutable. C is a temporary host-owned
writable projection used to construct and verify immutable F; agents never
receive it.

Private runs keep Q, W, P, C and F as Btrfs subvolumes in their root-private
workspace under the binding root. An ordinary run keeps its immutable launch
snapshot in the run's root-owned `trees` directory. The caller cannot choose
either path, and worker mount namespaces receive only fixed views.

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

Private writer runs capture final root P, inventory Q→P and construct clean C/F
under live custody. Exact whole-tree comparison establishes a matching candidate;
it does not itself authorize acceptance or application.

The private path separately runs the original-admission test and diagnostic
gates in fresh F derivatives, with no P view or host services. It retains
bounded exact command output and kernel resource counters after native drain,
then rechecks immutable F. Serial verification uses admitted run limits;
nonzero exits fail, and timeout, output-limit, PID-limit or OOM outcomes are
errors. These results are verification evidence, not acceptance.

After inference and all issued groups drain, the held owner freshly rechecks F,
verification and quotas. A root-private immediate transaction binds acceptance,
pending application, evidence and predecessor lineage. Neither public admission
nor worker-owned execution SQLite authorizes that transaction. Application needs
the live returned token and original project/F descriptors. It preserves third
states and refuses unlisted directory descendants. Only complete publication
and read-only retirement of the retained run graph permit normal success.

Live publication retains displaced objects under deterministic sibling names;
it never performs a compensating exchange or automatically unlinks a stage or
retirement. This preserves later writes through an editor's still-open file
descriptor. Displaced third states record a conflict and their retained path.
Existing-directory mode changes preserve the inode and unselected children.
Nonempty directory removal and unsupported directory metadata/type replacement
refuse rather than discard a subtree. Retained-object collection, namespace
isolation against hostile host writers remain unimplemented; these objects are
not covered by private workspace quotas. Recorded private application can resume
from exact Q/F states; unknown stages and third states remain retained conflicts.
Unresolved project journals block another writer without restarting SDK work.
See [private settlement](tests/lab/PRIVATE-SETTLEMENT.md) for the exact boundary.

Evidence handoff and publication selection are separate. The runtime passes
validated causal handoffs and full immutable filesystem evidence to the actual
downstream worker without an intermediate curator. Validation does not approve
semantic content. Only a writer's explicit changes to its W affect that scope's
proposal; joining branches does not copy their files into the parent.

Workflow source has no settlement-selection API. Workers choose what to leave
in root W through ordinary project edits. No separate LLM proposal receiver or
receiver-curation acknowledgement is required. The host:

1. captures immutable P from the actual final held root W;
2. inventories exact Q→P state;
3. selects every non-protected change in Q→P with one fixed host policy,
   never adding files merely because they are available as incoming evidence;
4. projects C and immutable F;
5. verifies F;
6. commits settlement only when all exact evidence passes; and
7. applies with exact live conflict checks.

An empty run is a no-op only when Q and P are exactly equal. Application never
silently overwrites paths changed in the live project since Q.

Displaced live objects remain named after application. Even an exact baseline
match does not authorize unlinking: an editor may still write the original
inode through an open descriptor. Application and recovery retain these objects
instead of attempting automatic cleanup.

The user-side admission captures Git's tracked paths, ignore-rule contents and
case setting in the hashed project context. A pinned, bounded matcher uses
only that policy to exclude existing and newly created names, including during
measurement and recovery. It never reads worker-edited rules or the host's
later Git state. Tracked paths stay visible, and excluded directories are not
descended into. Policy matching can only remove paths from import and
comparison, never add authority. The
root import admits a source entry only when the storage user could read it
under plain DAC, whatever its owner or link count, and writes a fresh
storage-owned inode without set-ID bits, so Q exposes nothing the user could
not already read.

Handoff completion, validated evidence and accepted optimization experiments
are not proposal acceptance. Historical lab receiver offers and acknowledgements
are not production settlement prerequisites or authority. See
[the orchestration contract](ORCHESTRATION.md#evidence-handoff-is-not-final-settlement).

## Recovery

Root lifecycle records, retained bodies, source-snapshot receipts and public
private-run results use one no-replace publisher. It writes complete bytes to
root-private staging, sets the record's fixed custody, syncs the file, links the
final name and syncs its directory. Exact retries reclaim only authenticated
staging for that name and validate existing final bytes and metadata. Different
final content or custody refuses without repair. Public presentation keeps its
one-shot lifecycle; old fixed-name presentation staging requires reconciliation.
Concurrent terminal readers defer while the staging link still exists; they
never accept a multiply-linked result or mistake this publication window for
evidence corruption.

Terminal delivery can resume from the exact root-owned execution result and its
last committed completion marker. Startup revalidates original private input and
release identity under the intake lease, holds the issued identity lease and
freshly checks process absence. It opens no semantic database or private tree
for mutation. The original completion timestamp makes publication an exact
no-replace retry, including a killed publisher's two-link window. A missing or
older completion marker, changed outcome, changed public terminal or live issued
group refuses without launching a worker unless an independently committed
root recovery bundle supplies the exact unfinished terminal phase.

Before acceptance, that bundle binds original admission, authored result,
Q→P selection, F, verification and every retained object. Recovery independently
validates immutable Q/P/F, physical UUIDs, quota membership, the accepted
predecessor chain and fresh absence while holding identity, intake and settlement
leases. Only then can the settlement owner return a new live token for its
original pending acceptance. Neither a row nor supplied hashes can do this alone.
Recovery derives the review outcome and refusal from the saved selection and
verification separately: a protected-only delta remains rejected even when its
verification passed, and delivery preserves that selection-refusal reason.
Per-operation intents and displaced Q witnesses distinguish an interrupted
type-change removal from a missing live preimage. Committed application is never
republished over later edits. Interrupted one-way retirement/scratch seals are
observed and committed without writable resets or deletion. A saved semantic
result permits scratch-only continuation, including read-only runs.
No recovery path reopens delegated SQLite, creates snapshots/quotas, launches
SDK or verification work, or contacts a provider. Missing bundles, physical
drift and inconsistent history refuse. Mid-SDK recovery and power-loss/remount
durability remain unestablished.

Offline release replacement inspects both the system manager and the existing
UID-1000 user manager for workflow services/timers. Missing or unreadable
inspection of a live user manager refuses; installation never starts that
manager. The private identity lease remains held through activation. A handled
replacement or partial activation failure shuts admission down again and
preserves shutdown errors alongside the original failure. This does not promise
SIGKILL/power-loss activation recovery or historical-run reconciliation.

Raw physical store and private run directories remain root:root mode `0700`.
Ordinary admission claims its `trees` directory as root:1000 mode `0750` and
keeps it so: the storage UID reads its launch object through it but cannot
add, rename or remove entries. Permissive retained stores refuse rather than being tightened
and adopted: permission changes cannot revoke an already-open writable file
description. New objects are created only after root takes exclusive ancestry.

The private SDK/control connection puts persistent execution SQLite, SDK state,
outputs, notes, command/evaluator scratch and parser/publisher scratch in one
root-private Btrfs `scratch` subvolume. When traditional qgroups are enabled,
a fixed 256 MiB referenced-byte leaf limit prevents reflink sharing from evading
that bound, and scratch is also a member of the run qgroup. With quotas disabled,
the same isolation runs without a disk-space limit; no qgroup is created or
inherited. Only a successful kernel status check permits this mode, never a
permission or I/O failure. Admission pins the mode for workspace snapshots,
scratch and recovery. Changed modes, limits or membership refuse without repair.
Root lifecycle records stay outside scratch, so enabled quota exhaustion cannot consume
their recording space. The filesystem reserve applies in both modes. After returned execution and authoritative drain, scratch
is sealed read-only and retained. Owner death retains the unfinished scratch;
automatic interrupted-scratch reconciliation is not implemented.

Verification uses separate F derivatives, accounted when quotas are enabled, for its project and
scratch. Retained live-publication witnesses remain outside private quotas.
Quota-disabled execution uses the same SDK executor and custody checks.

SQLite is authoritative. D-Bus and filesystem notifications only wake
recovery. Deterministic workspace identities let the coordinator reconstruct
forks and checkpoints before capture and cleanup.

Recovery fails closed on semantic drift, missing receipts, changed immutable
objects, active descendants, unknown mounts, foreign subvolumes, or incomplete
settlement.

## Production review blockers

At minimum, a production review must separately approve:

- the selective extension/settings capsule and external inference transport;
- complete workspace-graph persistence and compaction recovery;
- quotas for large and adversarial filesystems;
- native broker and systemd policy;
- provider authentication and refresh outside the worker;
- extension loading without installed release `node_modules`;
- conflict, rollback, replay, and cleanup integrations; and
- warm, cold, interrupted, and hostile disposable-host tests.

Prior disposable-host results do not establish the current private SDK
connection. The credential-delivery and automatic restart implementations
used by that route are removed. Current acceptance must exercise the actual
private owner, SDK, capture and terminal paths; fixture tests and a successful
build do not change `productionAdmission: false`.
