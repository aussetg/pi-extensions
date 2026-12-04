# Private final candidates

This document records the candidate and command-gate milestones of step 5.
The subsequent [private settlement](PRIVATE-SETTLEMENT.md) path now connects
atomic acceptance, conflict-checked live application and immutable retirement.
Passing candidate or verification receipts alone remain insufficient authority.
Failed command gates present `private-proposal-verification-failed`, nonretryable
and retaining authored output. Live conflicts and interruptions also require
reconciliation.

## Connected boundary

1. Drain authored control and issued jobs; check the fully joined live graph.
2. Consume root mutation once and snapshot the actual final root W as P.
   Rollback replacement is followed. A branch capture cannot select P.
3. Inspect complete immutable Q/P trees. Select all non-protected changes,
   including unpublished files left in root W. Incoming branch files do not
   enter P unless a downstream writer incorporated them.
4. Publish the inventory: the complete Q/P comparison, each tree walked once
   by one native `tree` process with the admitted ignored paths excluded.
   Directory moves therefore retain all changed descendants.
5. (Removed.) The no-data send, its broker/collector and the parser process
   only re-derived a subset of step 4 and capped proposals at a few thousand
   paths. The send and parser evidence below is historical.
6. Create writable C from the held Q. A separate capability-empty publisher
   receives read-only P and writable C. It removes selected entries deepest
   first, creates directories shallowest first, copies fresh files and confined
   symlinks, and restores directory modes. It does not recursively delete
   unlisted descendants or follow directory symlinks.
7. Drain the publisher. Clean-import F from C, rather than snapshotting P or C.
   Independently inspect the entire F tree and compare it with Q plus the exact
   selection. Account C/F alongside every retained run object.
8. Run each original-admission test/diagnostic command in a fresh writable
   snapshot of that exact held F. No P or incoming evidence mount is exposed.
   Drain the whole process tree, retain exact bounded stdout/stderr and kernel
   resource counters, and recheck F before and after every check. Explicit
   not-applicable gates retain their admitted reason.

Verification is serial, after authored worker drain, and uses the admitted
run's memory/task limits. Other contained command roles keep their existing
smaller ceilings. Output shares the run's reserved allowance with commands and
measurements. Nonzero exits fail verification; timeout, output-limit, PID-limit
and OOM outcomes are errors. Verification derivatives and their writes remain
retained, but those writes never enter F.
State, execution scratch and command streams occupy fresh subdirectories of a
second quota-accounted snapshot. Only those subdirectories are mounted; its
project files are not exposed. This keeps scratch within the run quota without
inserting runtime files into the verification project.

No receiver agent, curation acknowledgement or automatic branch merge is added.
There is no reconstruction entry point. Original admission, live descriptors,
object identity and one-shot owner state select physical inputs. Saved hashes,
semantic checkpoints and `verified-candidate-not-accepted` receipts cannot
authorize acceptance, application or deletion.

## Bounds and retained failures

- Tree inspection: 10,000 entries, depth 32, 256 MiB per tree, 64 MiB per file.
- Send: one complete 1 MiB pipeful, protocol 1, flags 9, 10-second broker
  deadline. Overflow and partial streams refuse. A stuck kernel task retains
  custody until actual process absence.
- Plans, parser output and inventory: independently bounded 16 MiB artifacts;
  small lifecycle completion records bind their hashes.
- Unsupported topology/metadata and incoherent ancestor selections refuse.
  Protected changes remain in P and are excluded mechanically.
- Publisher failure leaves partial C. Parser tampering or cancellation cannot
  produce an accepted proposal. All immutable evidence and failed attempts stay
  retained.

The new `pi-workflow-private-final-send-request` policy is distinct from the
historical single-checkpoint request and its smaller candidate limits. The
older `private-proposal.ts` / `private-candidate.ts` recovery and review adapters
are not used by this path.

## Evidence layout

Under the root-private workspace:

- `final-proposal-plan.json` and `final-proposal-complete.json`: final-root
  preflight, explicitly `preflight-not-settlement`.
- `final-settlement/`: raw send, broker/collector observations, parser output,
  exhaustive inventory, publisher completion and candidate completion.
- `scope-workspaces/candidate-{C,F}-*.json`: creating observations and
  accumulated quota membership.
- `scope-workspaces/verification-*.json`: fresh F-derivative creation and quota
  accounting.
- `final-settlement/verification-*`: admitted plan binding, command streams,
  per-check results and the aggregate verification result.
- `scope-storage/<run>-final-{parser,publisher}/`: issuance, grants, resources,
  native process observations and fresh drain.

Worker notes, inputs and execution SQLite remain separate from these
root-owned lifecycle records. Public admission databases are not replaced.

## Validation boundary

### Candidate-only evidence

Candidate source
`3c0d278d0344455dc540968bcb477b60f7e10544da7bbbcab55e110a38fda2d9`
passed nine focused lifecycle cases and four ordinary result-reader cases.
The lifecycle cases cover final-root selection after rollback, sequential and
scoped writers, a large plan, directory moves and type changes, safe symlinks,
cancellation, quota drift, parser tampering and publisher interruption.

Independent inspection mounted the retained image read-only with log replay
disabled and verified an unchanged image hash. It checked Q/P/C/F identities,
clean F ancestry, exact selected trees, quota membership and process drain,
then reparsed all five successful candidates' retained send streams outside
the VM. Failed source copies remain retained. The preceding broad run passed
57 of 58 cases; its topology failure was corrected and rerun in the focused
suite. It is not counted as a passing full-suite run.

### Command-gate evidence

Runtime source
`4cc29150f84e9380d295dffe9008ce0904cf27f145875c2aa8e3bd76c6b3660d`:

- 453 unit tests, both typechecks, build, production smoke and source audit passed.
- Full VM run: 59/60 lifecycle/inference cases passed, plus 4/4 publication
  cases. The sole failure was a cancellation fixture reading `semantic.json`
  before its write completed. All final-verification cases passed.
- Independent read-only image inspection checked all 11 completed candidates,
  replayed their send streams, reconstructed verification plans from original
  admission, and checked 20 command receipts. Project and scratch derivatives
  were distinct, quota-accounted children of F. Original F files were unchanged;
  verification writes stayed in the derivatives. Exact output, output-budget
  accounting, native drain and caller-visible receipt hashes agreed.

Fixture-only source
`021bf797c3fb6b2d1264d13e1aade942249ad795356f15f29c9f5d4e9418a474`
waits for the atomic issuance record before reading configuration. Only the
monitor and test selector changed; runtime source remained byte-identical.
All nine selected cancellation/verification cases and four publication cases
passed. Independent inspection also checked this image's four candidates and
six completed command receipts. The full suite was not repeated after that
fixture fix.

Earlier source `d57547ebeee9…` retained two unexpected diagnostic failures.
Kernel records identified rejected forks at the old 32-task ceiling; a separate
syscall-filter probe succeeded. Source `5cb9014648d6…` passed four focused
lifecycle and four publication cases after serial verification began using
the admitted run limits. Both experiments remain retained.

Both inspected images kept their exact hashes with replay disabled. Final
cleanup checks found no loops or workers and unchanged BPF links/program IDs.
Passing command gates still do not supply settlement-wide process-absence
authority or atomic acceptance. Verifier-specific timeout, output-exhaustion
and explicit-N/A VM cases remain to be added; shared command-runner fault tests
and outcome-classifier unit tests cover those underlying paths.

Validation uses immutable source copies, dummy credentials and a local HTTP
fixture in the isolated VM. No host installation, Pi reload or live-provider
call is involved. SDK 0.83.0 evidence does not establish installed Pi 0.85.1
compatibility. Every result remains `productionAdmission: false`.
