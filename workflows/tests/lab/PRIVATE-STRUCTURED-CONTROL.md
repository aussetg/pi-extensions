# Historical milestone: serial read lanes

This records the earlier serial implementation and its immutable evidence.
The current path is described in [Private concurrent scopes](PRIVATE-CONCURRENT-SCOPES.md).

At this milestone, the private path connected `unroll`/`item` worklists and read-only
`map`/`parallel` control, including nested lanes and durable evidence joins.
**This is partial structured execution support, not physical fork/join.**

## Connected boundary

| Control | Private behavior |
| --- | --- |
| `unroll` / `item` | Sequential read/write agents; durable manifests, ordered items, skipped remainder and repeated planning passes. |
| `map` / `parallel` | Entirely read-only workflows; one lane at a time, deterministic keys/order, nested scopes and empty maps. |
| `errors: "collect"` | Retain lane failures and continue later lanes. Successful results become joined evidence. |
| `errors: "fail-fast"` | Record the failed lane and cancel unstarted lanes without issuing their agents. |

The private scheduler runs one SDK epoch at a time, even if the admitted
concurrency ceiling is higher. It does not promise overlapping SDK execution.
All read lanes use the same held W through read-only mounts; every finished
agent still receives its own immutable capture. There are **no independent
branch working trees or physical workspace merges**.

Admission rejects any workflow combining a `map` or `parallel` site with a
write descriptor, even if that writer would run outside the structure. A lane
name or semantic hash cannot grant a writable fork. Commands, measurement,
extension capsules, settlement, application and retirement remain blocked.

## Suspension and evidence

SDK completion suspends control until the owner drains the process tree,
captures W and runs the separate finalizer. Worklist wrappers now propagate
that suspension without marking the active item or worklist failed. Reviewed
control can reconstruct prior completed items, consume the finalized handoff
once, and continue the remaining manifest.

`private-agent-frontier.ts` checks the pending semantic state in the finalizer,
continuation and SQLite continuation transaction. Only one waiting agent and
its open structural ancestors may remain unsettled. Empty preclaimed sibling
scopes are allowed; another outstanding effect or unrelated open structure is
not. Missing, cyclic, cross-run or mismatched ancestry refuses.

Structured continuations reconstruct prior completed calls without rerunning
SDKs. Successful continuation cannot skip its finalized agent. Join records
bind lane terminal keys, failure policy and output order.

Incoming evidence follows the causal scope:

- A lane receives prior calls in its own scope and ancestor calls before its
  fork cursor, not an unjoined sibling's output.
- After a completed join, downstream agents receive completed lane evidence.
- Input indices bind the sealed boundaries and checkpoint associations.
  Altered evidence fails integrity validation; it is not converted into a
  successful join or a retryable SDK execution.

These are semantic evidence joins, not filesystem acceptance. Normal authored
lane failure reaches the caller as `failed`. Corrupt or interrupted private
execution remains a non-retryable reconciliation wait. Writer worklists retain
the existing `private-proposal-awaiting-settlement` result. Neither public
admission database is replaced, and consumed runs cannot relaunch.

## Validation

Local checks passed: **410 unit tests**, project/flow typechecks, release build,
production smoke and source audit.

The final immutable source passed **34 VM cases**: 30 connected lifecycle cases
and 4 publication/custody cases. The nine new lifecycle cases cover:

- Writer worklist with two planning passes, three SDK executions, one skipped
  item and distinct captures; cancellation in its second SDK and finalizer.
- Nested read-only parallel/map lanes, an empty map, four SDK executions and
  four captures. Each lane reads ancestor evidence only. The final agent reads
  all three joined results through the actual SDK.
- Cancellation in the second structured SDK and finalizer.
- Altered prior-lane evidence, rejected before the third checkpoint.
- Actual `collect` and `fail-fast` outcomes, including non-issuance of the
  fail-fast sibling and normal failure delivery.

Independent archive verification checks checkpoint predecessors, access
grants, quota membership, join hashes, causal input sets, sealed file bytes,
copied incoming results and completed/interrupted worklist states.

Source:
`sha256:db8b5443fa6b2f5fc67156985af0dc7720eb9b64f77b73354a2b37c6a49e257d`.

| Archive | SHA-256 |
| --- | --- |
| Lifecycle | `d6621f5b2cb59539a210adb0ec969ef6b7338368fdf4aeaab97a75ae089683fa` |
| Publication/custody | `fb772d02705d442ddb8df0241948d65249018c2898437492d94ec6cdbbfa8c0a` |

Evidence, `verify.py` and `structured-verification.json` are retained under
`~/.local/share/pi-kernel-lab/experiments/structured-control-db8b5443fa6b2f5fc67156985af0dc7720eb9b64f77b73354a2b37c6a49e257d/`.
Drivers: `private-result-check.sh` and `private-result-lifecycle-check.sh`.

Failed sources remain separately sealed: `3da15e1f40c5` had an unchecked array
access in the fixture; `f4cb5ee2fd83` exposed the remaining one-agent-only SQLite
continuation check; `571a9d3b3ca1` incorrectly expected normal failure delivery
for corrupted private evidence rather than reconciliation.

All results remain `productionAdmission: false`: pinned SDK 0.83.0, localhost
HTTP and dummy credentials, not installed Pi 0.85.1 admission or live-provider
validation. Test images are detached, SDK/inference workers are absent, exact
BPF program/link IDs are unchanged, and VM networking is disabled. No host
installation, Pi reload or formatting occurred.

To finish the original structured-execution scope, connect separately owned
concurrent SDK workers, independent branch workspace lineage, and full immutable
filesystem evidence mounts alongside committed handoffs. A join resumes the
unchanged parent; it never merges branch files. Receiving agents decide how to
combine changes. The serial read-lane implementation does not
establish those properties.
