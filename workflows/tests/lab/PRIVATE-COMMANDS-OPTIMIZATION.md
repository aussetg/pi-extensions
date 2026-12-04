# Private commands and optimization

This step connects reviewed commands and the optimization loop to private
execution. It does not connect final proposal settlement, verification,
acceptance, live-project application or retirement.

## Commands

- Original admitted descriptor sites and resource hashes select profiles,
  effects, arguments, environment and the private native executor.
- Arguments replace whole argv tokens, never shell fragments. Project-path
  arguments are anchored to the project mount, not a nested launch cwd.
- Each command exclusively leases its scope. Read-only commands use immutable
  snapshots. Temporary commands use writable derivatives whose final captures
  are retained; parent W is unchanged.
- Each job has fresh state, output and namespace views, cgroup limits, a
  deadline and whole-process-tree drain. Nonzero exits, timeouts and output
  truncation remain explicit outcomes. A shared allowance bounds retained
  stdout/stderr; interruption never refunds an uninspected reservation.
- Raw outputs stay outside control's mounts until drain. Exported artifacts
  are digest-checked and linked to durable command completion.
- Causally downstream agents receive indexed results and exact artifact files
  at `/inputs/effects/`. Unjoined siblings remain invisible; durable failed
  joins can still expose successful commands. These inputs are read-only and
  included in finalized evidence boundaries.

`workflow-private-command-worker` uses the existing private native custody
boundary. Node requires narrow socket-type queries on inherited fd 1/2 to
recognize its stdio; those queries are permitted for SDK/command workers,
without permitting socket creation or arbitrary socket options.

## Measurement and rollback

`private-measurement-authority.ts` binds the actual evaluator, metric policy,
sampling and write paths to original caller admission. A profile without that
caller-bound use is refused.

The owner snapshots current root W and keeps an exclusive pending measurement.
Complete Q/candidate inspection hashes bytes and metadata and detects changed
paths. Bounds are 10,000 entries, depth 32, 256 MiB total and 64 MiB per file;
unsupported ownership, xattrs, file types and hardlinks refuse. Bounds never
silently omit changed files. This inspection is not final proposal curation.

Every warmup/sample runs in a fresh read-only evaluator namespace with separate
scratch state and owner-selected physical-core affinity and cgroup limits.
Only after all evaluator groups drain does a fresh parser consume their
retained streams. Control cannot access raw evaluator/parser state and outputs.
The parser extracts and aggregates declared outputs, compares against pinned
baseline/reference observations and evaluates scope, improvement, targets and
guardrails. Environment identity includes the native program and resource
configuration. Completed copies are then exported to semantic execution.

Root holds the baseline, best and pending descriptors. Authored disposition
must match the exact pending measurement; an unacceptable result cannot be
accepted. Rejection creates new W from the held best tree. It restores both
contents and topology, including files deleted by the rejected experiment,
and removes rejected additions by replacement rather than an inverse patch.
Old W and immutable candidates remain retained.

SQLite records normalized results and private semantic checkpoint associations,
not fabricated legacy physical checkpoint rows. Experiment receipts say
`experiment-not-proposal-acceptance`. Captures, result hashes and artifact
metadata cannot authorize physical reconstruction or later settlement.
Interrupted runs require non-retryable reconciliation.

## Validation

The fixtures run the actual `builtin:optimize` and `builtin:package-audit`,
not replacement workflows with similar names. The optimizer measures a
baseline, accepts an improvement, rejects a regression, verifies exact
restoration and reaches normal caller delivery at the settlement wait.
A second case rejects a numerically better candidate that writes outside
the caller's paths. Package audit executes its real inventory command in
two lanes; seven SDKs read exact command evidence and complete the portfolio.

Additional cases exercise temporary isolation, nonzero exit, timeout, output
limit, command cancellation/owner death, sample cancellation, parser
configuration corruption and interruption during rollback.

Local checks passed: **431 unit tests**, project/flow typechecks, release build,
production smoke and source audit.

The final immutable source passed **56 VM cases**: 47 connected lifecycle
cases, 5 native host-inference cases and 4 public-result/custody cases.
Independent verification checked source and transferred archive hashes,
snapshot lineage and accumulated quotas, native drain receipts, exact command
streams and shared output accounting, parser input copies, complete measurement
inventories, caller-scope rejection, semantic checkpoint associations, exact
best-tree restoration, and package-audit's causal command evidence.
The previous scope, handoff, filesystem-mount, inference-authority and
immutable public-admission checks also passed.

Source:
`sha256:97e8fd0cef19a63e2368f3470d30d61f1051ac2c7dfe6e1f02c00d34a28c7984`.

| Archive | SHA-256 |
| --- | --- |
| Lifecycle and native host | `d8bc4ced4e9609bbd32754e102d01fb1f066bf6b4603da25f6761636c79aabab` |
| Public result/custody | `c331ac5914c0096e9342c5560144dc78357f7c598cf7275fa23897a485bda05e` |

Source, drivers, archives, `verify.py`,
`command-optimization-verification.json` and the experiment ledger are retained
under
`~/.local/share/pi-kernel-lab/experiments/commands-optimization-97e8fd0cef19a63e2368f3470d30d61f1051ac2c7dfe6e1f02c00d34a28c7984/`.
All 11 independent archive sets, including failures, were transferred and
hash-verified. Failures exposed stdio filtering, artifact deduplication,
private measurement recording, nested project-path handling and fixture
expectations; fixes used fresh sources and state, not repaired experiments.

Disposable images are detached, worker processes and transient workflow units
are absent, and guest networking is disabled. The exact three BPF links
`[2, 3, 4]` and all 32 program IDs are unchanged.

All evidence remains `productionAdmission: false`.
The tested SDK is 0.83.0; installed Pi 0.85.1, live providers and production
host admission remain unvalidated. No host installation or Pi reload is part
of this step.
