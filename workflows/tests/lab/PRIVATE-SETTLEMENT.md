# Private settlement

The private owner now connects final verification to atomic acceptance,
conflict-checked live application, immutable retirement and normal result
delivery. This is laboratory integration, not production-host admission.

## Custody and commit

- Original admission opens the live project before importing Q. That exact
  descriptor stays held; application does not reopen a supplied project path.
- A root-private journal reserves the project's writer lane when settlement
  starts, after authored execution. A per-run descriptor lease proves the owner
  is alive; any exit before acceptance records `abandoned`. Neither public
  admission nor private execution SQLite is opened for writing by settlement.
- Authored workers and control drain first. Inference closes and its group is
  removed before candidate construction. Verification uses fresh derivatives.
- The owner freshly checks its parent cgroup has no issued groups or residents,
  and no UID-2000 identity survives. It rechecks exact held F, fixed selection,
  original verification authority and storage quotas.
- One immediate SQLite transaction, with full synchronization, records accepted
  F, exact evidence hashes, authored-outcome hash, predecessor acceptance and
  pending application, and advances the private accepted lineage.
- Only the settlement owner's returned live token can enter application.
  Recovery first validates original input, the committed root bundle, current
  Q/P/F, quotas, lineage and process absence under the original leases.
  A saved row, supplied hash, cloned token or checkpoint alone cannot mint it.

## Publication

All selected live paths preflight before any write. Exact Q is eligible; exact
F is already applied. A third state is preserved and recorded as a conflict.
Unlisted descendants prevent directory removal.

Publication uses held-root, no-follow traversal and descriptor-relative
`renameat2` operations. Selected removals run deepest first and creations run
shallowest first. Directory type changes are separated into removal and
creation. No recursive deletion or unselected subtree replacement is used.
Displaced files and empty directories remain under deterministic sibling
`.pi-live-apply-*.stage` or `.retired` names. Automatic publication never
exchanges them back or unlinks them: an editor may still hold a writable
descriptor. A displaced third state is a durable conflict even if the target
already equals F. The application record lists every applied path and every
retained sibling, and a conflicted run's message repeats them; collecting the
siblings is still pending.
Nonempty directory removal refuses before any selected write; its descendant
retention needs a separate, external store. The older manifest route also
refuses whole-directory type replacement instead of staging an empty tree.
The live project name must still denote its originally held directory.
Existing-directory mode changes recheck the opened inode and its current value,
preserve unselected children, and record synchronized per-path progress.

Exact selected postimages and unchanged immutable F are checked before recording
application. Each published path also leaves a synchronized progress record.
An interruption retains partial publication and keeps the accepted row's lane,
blocking writers on overlapping roots until recovery finishes it.
Fresh-owner recovery can continue exact pending Q/F states from the committed
root bundle. Unknown stages and displaced third states become retained conflicts.
Type-change intermediate absence additionally requires its exact deletion intent
and displaced Q witness. No authored worker is relaunched.
After execution, application and retirement have returned, root saves the exact
result and commits a terminal completion marker. A fresh canonical run-ID owner
can deliver that committed result under the original intake and identity leases,
after a new process-absence observation. Delivery uses the original completion
time and no-replace publication; it opens no W, semantic database or provider.
Before acceptance, a separate root bundle commits the authored result, complete
selection, F, verification and retention inventory. Recovery can finish pending
application, interrupted object retirement and scratch sealing. A committed
application remains historical even when an editor subsequently changes files.
An older retired run may deliver its result after a newer accepted successor
without rewriting that successor. Read-only semantic completion has a separate
scratch-only continuation.
Mid-SDK interruption without a saved result, older journals, corrupted authority
and changed public terminals still require reconciliation.

## Retirement and delivery

After application, the owner one-way seals every held run object read-only and
records the exact observations and quota membership. This retires mutation
authority while retaining the complete causal filesystem evidence, including
unpublished files and rejected experiments. It does not delete that evidence.
Verification rejection also retires its retained graph without accepting F.

Only complete application and retirement deliver the authored result as
`completed`, without changing its value. Verification failure and live conflicts
return nonretryable waits with the authored result and settlement summary.
Interrupted or ambiguous work returns reconciliation-required. Only executing
and accepted rows block later writers, and only on overlapping roots; a
conflicted row is retained evidence. Recovery of a run whose row another writer
abandoned reports `private-proposal-abandoned` without applying anything.

The journal retains at most 1,024 run rows and refuses on its 256 MiB database
bound. Tree, output, filesystem-reserve and run-quota bounds still apply.

## Validation boundary

Tests explicitly include the extension in their isolated settings; the host's
disabled default is unchanged. Tests use immutable, hash-verified sources,
dummy credentials and an unprivileged localhost provider in the kernel lab.
Every result remains `productionAdmission: false`.

These fixtures ran with SDK 0.83.0 while the host ran Pi 1.0.4; they do not
establish installed-version compatibility, host deployment or live-provider
approval. The bundled SDK now follows the installed Pi; see README "SDK version".

## Retained experiments

Local verification passed 466 unit tests in 60 files, both typechecks, build,
production smoke and source audit. The final presentation-wording change also
passed the 14 execution/settlement unit tests; the build and audit were repeated.

- `7832c31535fc15de3865a111657f6348e599de53836929d07e6b74c6994ad5f8`:
  9/10 selected lifecycle cases and 4/4 publication cases passed. The topology
  case exposed `ENOTDIR` beneath a selected file→directory conversion. The
  correction admits an absent child only under that selected conversion.
- `dc67a4c0c0eaf3bedab562072de4f53bf2b8bde307398dff29c04223a0200374`:
  11/14 selected lifecycle cases and 4/4 publication cases passed. Three new
  builtin fixtures excluded the builtin registry; no workers started for them.
  Their registry and model-route declarations were corrected.
- `d51428e4886256e532ed88f2279766e0ee5a6d9ec260a7d28af5c74ded6ebf54`:
  all four publication fixtures failed before workflow execution. The restrictive
  wrapper umask made compiled fixture resources untraversable. The driver now
  sets explicit public-fixture permissions; private custody permissions did
  not change.
- `3a18b5e2164fd906985cb2dc26c9e1faaf8da77eed687a698432091cc8869e23`:
  **62/62 lifecycle cases** and **4/4 publication cases** passed. All five
  inference cases failed in fixture setup because their caller omitted the
  source-path environment needed for explicit extension enabling. The complete
  lifecycle/inference run was therefore **62/67**, not a passing full suite.
- `951a05255cbc83ccb5ace86bb6f9e76519db1e29aed7ed7c41eb2c0d15b11b5f`:
  **19/19 focused lifecycle/inference cases** and **4/4 publication cases**
  passed: all five actual builtins, topology including an existing-directory
  mode change with an unselected child, verification failure/cancellation,
  conflicts, three settlement interruption stages, and all five inference
  cases. Retirement cancellation waited until a previously writable object
  was sealed. The other 48 lifecycle cases were skipped, not rerun.

Independent retained-image checks for `dc67…` verified 10 candidates and 18
command receipts. For `3a18…` they verified 17 candidates and 32 command
receipts. Both sets passed exact selection, clean F, stream reparse, quota,
process-drain, private-journal and live-path checks. Inspection used read-only
loops with replay disabled; the image hashes did not change.

The final focused artifacts independently passed the same checks for **12
candidates and 22 command receipts**. Successful/rejected graphs were wholly
read-only; conflicts and interruption matched their unresolved journal states.
The partial-retirement case retained a completed new seal and no aggregate
retirement completion. All five experiment archive sets were retained and
checked against guest hashes.

Final cleanup found no loop devices or UID-2000 workers. BPF links and program
IDs matched the fresh, same-boot baseline taken before the focused run. Lab
networking was disabled both persistently and live. No host files were sealed,
no Pi session was reloaded and no production/live-provider validation ran.

Dedicated verifier timeout, output-exhaustion, explicit-N/A and resource-refusal
VM cases remain unrun. Their shared command-runner paths and outcome classifier
have existing VM/unit coverage; this is not dedicated final-verifier coverage.
