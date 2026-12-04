# Private concurrent scopes and filesystem evidence

Structured control and evidence are connected and VM-validated in the private
agent path. This completes that implementation step, not production host
admission or the five built-ins' remaining lifecycle.
Reviewed commands and optimization are connected by the later
[commands/optimization milestone](PRIVATE-COMMANDS-OPTIMIZATION.md).

## Custody and execution

- `private-scope-custody.ts` holds live, single-use SDK leases and independent
  scope trees. It has no reconstruction or restart API.
- `private-scope-workspace.ts` implements forks and captures with held Btrfs
  descriptors, creating receipts, synchronized quota membership and the
  emergency reserve. Snapshot operations are serialized; SDK work is not.
- `private-scoped-launcher.ts` owns physical dispatch. Root does not read
  execution SQLite or interpret inference, research or artifact bodies.
- `private-scoped-control-entry.ts` owns the private semantic database and
  authored execution. Each SDK runs separately through
  `private-scoped-sdk-entry.ts`, with its own namespace, cgroup, state, outputs
  and protocol mailbox. It cannot reach the coordinator's database or siblings.
- Completion is scope-local. A finalized handoff is required before a
  successful attempt can complete; unrelated lanes remain active.

Original descriptor sites and binding hashes select access, model resources and
tools. Every SDK starts read-only. The native owner exposes writes only on the
exact held W, while the issued group is frozen and storage checks pass.
The owner drains the entire group, including detached children, before capture.
A saved fence or a sent signal never substitutes for fresh process absence.

Cancellation before launch consumes the unissued lease. Acquisition cannot be
abandoned while a reply is in flight; duplicate cancellation waits for the same
discard operation. Once a process is issued, cancellation requires its actual
group fence. Interrupted or corrupt runs retain their objects and require
non-retryable reconciliation.

## Two evidence layers

1. **Committed handoffs:** validated boundaries, producer/checkpoint identity,
   declared artifacts, notes, results and transcripts remain indexed and
   first-class. Successful producers inside failed but durably joined
   structures are not omitted.
2. **Full immutable filesystems:** predecessor captures and terminal branch
   snapshots are mounted at `/inputs/incoming/<id>/workspace`. The SDK prompt
   explicitly lists these paths and explains that auxiliary files, logs and
   unpublished work remain available.

Root resolves mount selectors only through its live causal scope table, then
binds the destination to the held producer or terminal scope. The SDK checks
the index and checkpoint labels against root-issued associations. Native mounts
use held descriptors, no-follow destination traversal, id mapping and
`ro,nosuid,nodev,noexec`; the source Btrfs subvolumes are themselves read-only.

An unjoined sibling is invisible. At join, the parent resumes its **unchanged**
W. Terminal snapshots carry success, failure or cancellation outcomes, including
nested lanes. No branch files are copied or merged into the parent. A receiving
agent decides what to inspect and whether to combine anything. Evidence access
is neither acceptance nor application.

## Shared host services

All SDKs share one durable inference/research budget and one serialized provider
channel. Root relays opaque bytes with a separately constructed role/kind prefix
from original admission. The unprivileged host verifies that binding before
credential access: an admitted route elsewhere in the workflow is not permission
for this SDK to use it. Relay receipts link the original binding, producer and
opaque request hash. Worker-selected hashes never become authority.

## Validation and remaining boundary

`private-launcher.lab.ts` replaces the serial phase-layout fixture while keeping
its lifecycle scenarios. It adds concurrent writers, nested independent forks,
unpublished evidence reads, explicit receiver combination, failed/cancelled
branch evidence, and concurrent cancellation, owner-death and quota faults.
`host-inference.lab.ts` checks the separate native host identity and rejects
cross-role/kind requests before any HTTP call or budget reservation.

Local checks passed: **423 unit tests**, project/flow typechecks, release build,
production smoke and source audit.

The final immutable source passed **47 VM cases**: 38 connected lifecycle cases,
5 native host-inference cases and 4 public-result/custody cases. These include
the previous 30 lifecycle scenarios, migrated to the new process layout.
The concurrent writer tests observe changing heartbeats in two distinct SDK
cgroups and W objects, capability-empty UID-2000 residents, and stable captured
heartbeats after drain. Actual SDK tools read the committed guide and unpublished
logs, reject snapshot writes, check mount flags and explicitly combine selected
branch files in the unchanged parent.

The failure cases include a useful producer inside a failed nested join and a
caught fail-fast join whose cancelled sibling left unfinished auxiliary work.
The receiver gets first-class committed handoffs plus all three terminal
filesystems with their actual outcomes. A self-consistently rehashed false
producer label is rejected before another SDK can run. Wrong-role, wrong-kind
and unknown-binding host requests are rejected before HTTP or reservation.

Source:
`sha256:9eec5bd3754ba5465900cbfc28471cdbfdf457a5cea79270e2b81b45a965c6be`.

| Archive | SHA-256 |
| --- | --- |
| Lifecycle and native host | `5d711190f09ed2ce2fddf4a52453496d286861aa942eaed18e3dd429feb0fc53` |
| Public result/custody | `bbe3ba735242058c08a4b71e28c33f65218750b1c0e9e8eacffd7b489bcb8b2e` |

Evidence, source, drivers, `verify.py` and `scope-verification.json` are retained
under
`~/.local/share/pi-kernel-lab/experiments/concurrent-scopes-9eec5bd3754ba5465900cbfc28471cdbfdf457a5cea79270e2b81b45a965c6be/`.
Independent offline verification checks source hashes, snapshot lineage,
accumulated quota membership, process/configuration associations, committed
boundary bytes, structural join hashes, causal incoming results, mounted
producer identities, role-bound opaque requests and worklist states. It checks
retained observations; it does not reconstruct live authority.

Failed sources remain separate: `8e6a06c28d11` exposed the stale release
entrypoint allowlist; `e02e45227934` exposed the remaining generic attempt
completion guard; `02a3615918ef` exposed pre-launch fail-fast cancellation;
`2e67775c2d94` exposed obsolete fixture mailbox paths, a raced cgroup observation
and an archive collector that incorrectly rejected interrupted temporary/final
hard links. Their source and failure evidence were not repaired in place.
Recovery read only the detached experiment copies with `rescue=nologreplay`.
The collector now stores inert bytes for both hard-link names without accepting
the partially published record.

All test images are detached, issued workers and transient run units are absent,
and VM networking is disabled. The final run preserved the exact before/after
BPF state: links `[2, 3, 4]` and all 32 program IDs.

Commands, measurement/rollback, extension capsules, settlement, acceptance,
live-project application and retirement remain blocked. Writer results remain
`private-proposal-awaiting-settlement`, with semantic output retained separately.
Public run/proposal admission databases stay unchanged and consumed runs cannot
relaunch. SDK 0.83.0 with localhost HTTP and dummy credentials does not establish
installed Pi 0.85.1 or live-provider admission. No host installation, Pi reload,
real credential changes or disk formatting is part of this validation.
