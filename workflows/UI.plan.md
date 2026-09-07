# Semantic workflow UI implementation plan

## Working rules

- Implement the semantic model before the TUI. Execution and durable evidence
  remain authoritative; projection and rendering remain read-only.
- Do not preserve old run databases, projection fields, table names, or
  internal presentation aliases. Make one final run-database format bump and
  require a rebuild.
- Never select a facet from a workflow ID, workflow name, prompt, operation
  title, descriptor binding, or arbitrary input/result key.
- Keep all projection reads inside the existing
  `WorkflowRunDatabaseReader.readSnapshot(...)` transaction.
- Keep artifact bodies out of overview projection. Facets retain operation and
  artifact identities for the existing inspectors.
- Add focused tests with each step. Step 10 assembles the complete fixture and
  acceptance matrix.

## Ordered implementation

### 1. Extract the experiment domain contract and reducer

Create `src/proposals/experiment-domain.ts` and move the experiment-domain
code out of `src/proposals/experiment-effects.ts`:

- exported measurement and settlement result types;
- strict result codecs and safe-text/ID/hash validation;
- observation and evaluation codecs;
- baseline/reference comparability checks;
- policy evaluation helpers; and
- one pure chronological history reducer.

The reducer must consume detached operation facts, not a database or UI
types. Its output must identify:

- the baseline, latest measurement, latest accepted best, and pending
  measurement;
- every accepted, rejected, failed, stopped, and cancelled experiment entry;
- exact candidate, accepted, rejected, failed, and active counts;
- the operation IDs for every measurement and settlement;
- target state from the accepted best only; and
- protocol corruption, including duplicate IDs, invalid links, a rejected
  baseline, multiple pending measurements, an ineligible acceptance, or a
  rejected restoration that does not match the accepted reference.

Add bounded, indexed database reads for experiment operations. Enforce the
existing hard experiment limit rather than relying on the default 256-row
operation page. Add a query for operations between a pending measurement and
its settlement so execution can retain the stronger “immediately settle the
latest measurement” rule without loading all generic operations.

Change both effect adapters to use the extracted codecs and reducer. Remove
the private `proposalExperimentHistory`, `measurementResult`, and
`experimentResult` implementations from `experiment-effects.ts`.

**Gate:** domain tests prove deterministic reduction, baseline/best updates,
normal rejection, pending settlement, interruption states, invalid links, and
duplicate/replayed evidence.

### 2. Make measurements self-describing

Make metric representation exact in
`src/measurements/metric-definition.ts` before adding any formatter:

- `number` is an unscaled finite value with an optional exact unit;
- `percent` is a ratio rendered as a percentage; percentage-point inputs use
  `number` with unit `%`;
- `duration` requires an explicit normalized source unit;
- `bytes` means a byte count; and
- a formatter may convert only when the normalized representation defines the
  conversion. Otherwise it must print the raw value and exact unit.

Extend the normalized metric contract with output ID, title, role, direction,
representation, aggregation, warmup/sample policy, target/improvement policy,
and guardrail reference/limits. Reject contradictory format/unit
combinations.

Add the canonical metric definitions to every completed measurement result
and measurement artifact. Make them part of result validation and identity:

- derive the metric/policy hash from the canonical definitions;
- require observations to contain exactly the declared outputs;
- validate finite aggregates and bounded samples;
- verify sample counts and recompute aggregates; and
- require all measurements in a series to use the same metric definitions,
  sampling, profile, environment, and write-path authority.

Expose these definitions on `ProposalMeasurement` in `workflow-api.d.ts`.
The projector must be able to interpret a completed measurement from its
result alone.

**Gate:** codec tests reject missing units, invented scales, mismatched
outputs, invalid samples, and changed metric definitions. A completed
baseline round-trips with names, roles, values, units, and sampling intact.

### 3. Replace `learned` with a semantic experiment report

Add a normalized report contract to the experiment domain:

```ts
interface ProposalExperimentReport {
  hypothesis?: string;
  intervention?: string;
  conclusion: string;
}
```

Normalize bounded safe Unicode text and reject control and bidirectional
override characters. A baseline report must contain only `conclusion`. Every
candidate report must contain all three fields.

Replace `learned` with `report` in:

- the settlement input and result codecs;
- `WorkflowExecutableRuntime`;
- `workflow-api.d.ts`;
- the settlement result and artifact;
- semantic input and experiment identity; and
- `src/builtins/optimize.flow.ts`.

For the optimizer, map the agent's hypothesis and change summary to
`hypothesis` and `intervention`. Keep its authored conclusion separate from
`measurement.evaluation.summary`; do not copy the host-generated evaluation
summary into trusted authored evidence.

Define the settlement receipt as a canonical wrapper that includes the
report, disposition, measurement identity, final state hash, and, for a
rejection, the exact physical restoration receipt hash. Keep the restoration
hash as a distinct field so projection can verify rollback rather than
mistaking the wrapper receipt for physical evidence.

Update `WORKFLOW_RUNTIME_API_DESCRIPTOR` so the public contract change
produces a new runtime API hash. Do not add a compatibility form accepting
`learned`.

**Gate:** typecheck the built-in workflow and test baseline/candidate report
shapes, report identity changes, receipt validation, and exact rejected
restoration evidence.

### 4. Add generic host-effect progress

Add a latest-value `effect_progress` table to the run database, keyed by
operation ID and bound to the run. Add its record/input types and strict
reader/writer methods. The writer must:

- accept only trusted runtime calls for an active host effect;
- bound and sanitize `message`;
- validate ISO time and non-negative safe counters;
- enforce `current ≤ total` when both are present;
- atomically replace only the latest record; and
- commit without changing semantic keys, call keys, result hashes, replay
  policy, or terminal operation state.

Expose progress only on a dedicated effect execution context, for example
`WorkflowEffectExecutionContext.reportProgress(...)`. Do not expose it
through the workflow authoring API or through `semanticInput` and
`journalIdentity`.

The measurement adapter reports:

1. zero completed invocations before sampling;
2. the current trusted phase (`warmup` or `sample`); and
3. an update after every completed warmup and measured sample.

Leave the latest record after termination, but always let the operation's
terminal status override stale progress.

Add `WorkflowEffectProgressProjection` to generic observability. Include an
observability/facet update token in renderer cache identity so a
revision-neutral progress commit refreshes tool receipts and the console.
SQLite change notification must wake live readers after every progress
commit.

Add the new table and indexes to the fresh schema and reserve the final
run-database format bump here; step 9 completes the same unreleased format.

**Gate:** persistence tests cover bounds, atomic replacement, wakeups,
revision-neutral writes, crash-stale progress, terminal precedence, and
measurement updates from `0/total` through `total/total`.

### 5. Add the closed semantic facet union

Extend `src/projection/types.ts` with:

- `WorkflowSemanticFacetProjection`;
- `WorkflowWorklistFacetProjection`;
- `WorkflowExperimentSeriesFacetProjection`;
- metric, observation-set, report, evaluation, and experiment-entry types;
- generic host-effect progress; and
- a bounded `projectionIssues` collection for malformed semantic evidence.

Add `facets` to `WorkflowRunProjection`. Facet types contain domain data and
source IDs only—no colors, glyphs, columns, widths, visibility flags, or
sparklines.

Add independent limits for:

- worklist groups and item windows;
- experiment metrics and sample summaries;
- terminal experiment tail entries;
- report/evaluation detail; and
- total facet bytes within the existing 256 KiB projection bound.

The experiment type must retain baseline, best, latest, active state, exact
counts, target state, and `omittedBefore` independently. The active model must
represent measuring, settling, and “measured, awaiting settlement” without
inventing a disposition.

The run projection must expose an exact `worklistFacetOmittedCount` whenever
the bounded worklist-facet window omits older worklists.

**Gate:** TypeScript exhaustiveness tests make adding a new facet kind require
an explicit projector and renderer.

### 6. Project worklist and experiment facets

Refactor `src/projection/run-projection.ts` into small pure projectors while
keeping one coherent outer snapshot:

1. project generic run/execution/attention/observability;
2. validate and project worklist state;
3. read only indexed experiment operations and latest effect progress;
4. run the shared experiment reducer; and
5. convert reduced domain state into the closed facet union.

For the worklist facet, use the existing durable manifest and monotonic item
state. For the experiment facet:

- derive `facetId` from the baseline measurement operation authority;
- render an active first measurement before it has a result;
- pair measurements and settlements only by durable order and IDs;
- copy canonical metric definitions and bounded aggregate/sample summaries;
- keep measurement and settlement operation IDs on every entry;
- derive `best` only from accepted settlements;
- treat rejection as a successful experimental disposition;
- leave a completed measurement pending if no settlement exists; and
- ignore generic agent failures before the next measurement as experiment
  entries.

Use exact SQL/domain counts across the bounded protocol history. Keep a recent
terminal tail while separately retaining baseline, best, latest, and active
records. Under byte pressure, remove old sample/report/evaluation detail,
then old terminal entries while incrementing `omittedBefore`; never silently
drop reference state.

Catch domain-codec or reducer failures at the facet boundary. Add a bounded
projection issue and omit the invalid facet while preserving the generic
execution view. Do not guess a plausible history.

Also change generic operation selection from an oldest-first page to a
bounded window that always retains active/attention operations and a recent
tail, with an exact omitted count.

**Gate:** projection tests cover coherent snapshots, generic-only workflows,
user-authored measurement workflows, measuring baseline, pending settlement,
accepted/rejected/best/target behavior, interruption and failure states,
restart/replay stability, corruption, truncation, and the global byte bound.
Use an artifact-store spy to prove overview projection never reads an
artifact body.

### 7. Rebuild shared run presentation around facets

Rebuild `src/ui/workflow-run-presentation.ts` as a pure semantic selection
layer over generic execution plus typed facets. It may choose labels and
status, but it must not lay out terminal lines or recompute experiment
history.

Implement deterministic headline selection in this order:

1. pending human action or failure;
2. the facet linked to the current operation;
3. active worklist or experiment progress;
4. enclosing `parallel`/`map`;
5. current generic operation; and
6. run lifecycle fallback.

Centralize semantic status rules:

- rejected experiments use a neutral/warning disposition, never error;
- failed measurement or settlement uses failure state and its operation ID;
- stopped/cancelled is distinct from rejected;
- target reached comes from accepted best;
- active host-effect progress is ignored after terminal operation state; and
- workflows without facets retain the useful generic execution signal.

Operation titles and descriptor bindings may improve the chosen label only
after semantic selection. Remove all direct worklist row construction from
the tool renderer.

**Gate:** signal tests prove the precedence rules and prove identical
semantics for built-in and user-authored workflows.

### 8. Add one width-aware shared facet renderer

Create `src/ui/workflow-facet-renderer.ts` with one entry point:

```ts
renderWorkflowFacet(facet, {
  width,
  density: "headline" | "compact" | "detailed",
  lineBudget,
  theme,
}): readonly string[]
```

Implement worklist and experiment branches as exhaustive cases. Put all
metric formatting, gains, target/guardrail labels, disposition styling, and
responsive layout here.

Experiment layout preserves, in order: primary metric, active/disposition,
baseline/best/gain, target, guardrails, observed metrics, recent reports and
trend, then evidence hints. Use stacked lines at narrow widths, compact rows
at medium widths, and a metric table plus recent ledger at wide widths.
Sparklines are optional and may use only bounded projected aggregates.

Every line must be sanitized and explicitly clipped by terminal-cell width
after ANSI styling. Never split a unit from its number when both fit as one
token. Add a final assertion in tests that `visibleWidth(line) ≤ width`.

Integrate the renderer into:

- `src/ui/flow-tool-renderer.ts`: build lines during `render(width)`, not
  during `update`; use headline density for collapsed receipts and compact
  density for expanded receipts before generic recent operations;
- `src/ui/workflow-console.ts`: place detailed facets before the generic
  execution tree and keep evidence drill-down IDs; and
- component cache keys: projection/observability version, width, density,
  theme, and line budget.

The collapsed receipt stays small. The expanded receipt remains within its
tool-card line budget. The console scrolls instead of requesting an
unbounded projection.

**Gate:** shared fixtures show that tool and console surfaces agree on
status, counts, baseline, best, and target while using different density.

### 9. Rename the old generic “presentation” contract to “worklist”

Perform the terminology rebuild after the semantic path is working:

- rename `src/runtime/presentation-contract.ts` to
  `src/runtime/worklist-contract.ts`;
- rename contract types, limits, reducer functions, IDs, executable-runtime
  fields, and database methods from presentation/group terminology to
  worklist terminology;
- rename fresh-schema tables and indexes to `worklist_groups` and
  `worklist_items`;
- rename event types and integrity errors;
- remove `WorkflowRunProjection.presentations` and all old projection/UI
  names in favor of the worklist facet; and
- update inspectors, tests, documentation, and source-audit expectations.

Keep only the public `flow.unroll` and `flow.item` names. They declare ordered
work, not layout. Do not add aliases for the removed internal names or old
database tables. Finalize the run-database format bump and rebuild fixtures.

**Gate:** `rg` finds no misleading generic presentation contract or
projection names, and old-format databases fail with the existing explicit
rebuild error.

### 10. Complete fixtures, restart tests, and validation

Add focused suites, preferably:

- `tests/experiment-domain.test.ts` for codecs, reports, metric semantics,
  receipts, and reduction;
- `tests/effect-progress.test.ts` for trusted progress persistence and
  wakeups;
- `tests/workflow-run-projection.test.ts` for facets, corruption, restart,
  replay, truncation, and byte bounds;
- `tests/workflow-facet-renderer.test.ts` for semantic and width fixtures;
- expanded `tests/workflow-console.test.ts`; and
- tool receipt tests for collapsed/expanded cache and resize behavior.

Build fixtures for generic, worklist, and experiment workflows in active,
completed, failed, stopped, and cancelled states. Include 40-, 72-, and
120-column golden cases. Include:

- baseline measuring before a result;
- live warmup and sample progress;
- accepted best and gain;
- rejected measured values with unchanged best and non-error styling;
- target reached only by accepted best;
- guardrail violations;
- failed measurement and failed settlement evidence links;
- stopped/cancelled measurement;
- generic pre-measurement agent failure;
- restart between measurement and settlement;
- restart after rejection;
- replay without duplicate counts;
- long-history truncation with exact omission;
- malformed formats, broken links, contradictory dispositions, and rollback
  mismatch; and
- an arbitrary user workflow using the same measurement protocol as the
  optimizer.

Run implementation and restart/live checks in the lab VM. Finish with:

```sh
npm run typecheck
npm run typecheck:flows
npm run test:unit
npm run build
npm run test:source-audit
```

Then run `npm run check` in the lab VM. Inspect the final source to confirm
that no projector or renderer checks workflow identity, prompt text, source
variable names, operation titles as selectors, or arbitrary result fields.

## Completion condition

The work is complete only when all 25 acceptance criteria in `UI.md` are
covered by an automated contract, projection, restart/replay, truncation, or
rendering test, and tool receipts and the console consume the same facet
formatter and semantic status rules.
