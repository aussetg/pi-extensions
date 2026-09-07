# Semantic workflow UI

## Status

This document defines the target workflow UI architecture.

There is no backward-compatibility requirement for old projections, internal
presentation names, or run databases. Prefer one clean semantic model over
workflow-specific adapters, compatibility aliases, or parallel UI paths.

Presentation must remain downstream of execution. A renderer can explain
durable workflow state, but it cannot grant authority, affect causal identity,
or become required for replay.

## Goal

Give every workflow a truthful and useful live execution view, and give
workflows that use a runtime-owned semantic protocol a dedicated-quality
domain view.

The governing rule is:

> Generic structure is inferred from semantic operations. Domain meaning is
> declared only through domain operations. Renderers choose presentation.

This means:

- every workflow gets lifecycle, execution, concurrency, progress, attention,
  failure, and evidence views;
- `flow.unroll` and `flow.item` produce a worklist view because they declare a
  durable worklist;
- `flow.measureProposal` and `flow.settleExperiment` produce an experiment
  view because they declare measurement and settlement semantics;
- `flow.ask` produces an actionable human-interaction view;
- arbitrary TypeScript, prompts, and JSON remain opaque; and
- adding a new dedicated view requires a real reusable semantic protocol, not
  the name of a built-in workflow.

A user-authored workflow that uses the same semantic operations must receive
the same quality of UI as a built-in workflow.

## Design boundary

The runtime can infer facts that its operations already guarantee:

| Durable source | Meaning the UI may use |
| --- | --- |
| run and operation state | lifecycle, order, duration, failure |
| scope and join records | nesting, lanes, concurrency, lane outcomes |
| agent telemetry | model turns, tools, usage, reported progress |
| `ask` records | pending human action and response |
| `unroll` and `item` state | manifest, active item, settled and skipped work |
| measurement results | metrics, samples, baseline, references, evaluation |
| experiment settlements | accepted or rejected disposition, rollback, learning |
| checkpoints and artifacts | evidence availability and drill-down identity |

The runtime cannot infer, in general:

- that an arbitrary loop is an optimization loop;
- that an arbitrary agent result field is a hypothesis;
- that one operation is an experiment because its title contains
  “Experiment”;
- that a failed agent was an experiment which must be rolled back;
- that arbitrary object keys should become table columns; or
- which arbitrary values are important to a human.

The UI must never recover this missing meaning by inspecting:

- workflow IDs or built-in names;
- source variable or helper names;
- prompt text;
- descriptor bindings beyond using them as bounded fallback labels;
- operation titles beyond using them as labels; or
- arbitrary workflow input or output field names.

## Architecture

```text
reviewed workflow source
          │
          ▼
semantic operations and runtime-owned protocols
          │
          ▼
validated durable facts
          │
          ▼
pure bounded semantic reducers
          │
          ├────────▶ generic execution projection
          │
          └────────▶ typed semantic facets
                                │
                                ▼
                    width-aware UI renderers
                    ├─ collapsed tool receipt
                    ├─ expanded tool receipt
                    └─ workflow console
```

### Generic execution projection

The generic projection remains the universal base. It owns:

- run lifecycle and attention;
- operation hierarchy and status;
- `parallel` and `map` topology, titles, and lane outcomes;
- current operation selection;
- agent attempts and telemetry;
- human interactions;
- resources, artifacts, checkpoints, and replay references; and
- exact omitted counts for bounded windows.

It must remain useful when no semantic facet exists.

Completed generic structure remains useful execution context. If a completed
run has no higher-priority semantic or attention signal, presentation retains
the latest completed `parallel` or `map` by operation order. The headline
uses its optional bounded title, or its operation kind as a fallback, plus
the exact settled-lane count.

This is still generic topology, not a semantic facet. A `map` lane does not
become a worklist item, and its key does not acquire domain meaning. Structure
titles are display metadata. They label projected durable execution but do
not participate in structural semantic input, join identity, or replay
matching.

### Semantic facets

A semantic facet is a typed, host-derived, bounded read model for one
runtime-owned domain protocol.

```ts
type WorkflowSemanticFacetProjection =
  | WorkflowWorklistFacetProjection
  | WorkflowExperimentSeriesFacetProjection;

interface WorkflowRunProjection {
  // Generic run, execution, observability, and attention fields.
  facets: readonly WorkflowSemanticFacetProjection[];
  worklistFacetOmittedCount: number;
}
```

The union is closed in each release. Adding a facet requires adding its
durable protocol, validator, reducer, projection type, renderer, and tests.
There is no workflow-authored facet registry.

Every facet must:

- derive only from validated durable facts;
- represent domain data, not rows, columns, colors, glyphs, or widths;
- have stable identity derived from its semantic authority;
- preserve IDs needed to inspect source evidence;
- expose exact totals and explicit omission;
- keep active and important reference state when history is truncated;
- be deterministic for the same durable snapshot;
- be detached from the database before it reaches a renderer; and
- stay within the global projection byte bound.

Facet projectors may branch on validated semantic operation kinds and result
formats. They may not branch on the workflow which used them.

### No generic semantic event bag

Do not add `flow.facet()`, `flow.emitUi()`, `flow.table()`, `x-ui-*` schema
fields, or an untyped semantic event stream.

Such mechanisms would let presentation data leak into replay authority while
moving validation and interpretation into every renderer. Domain protocols
should continue to persist their own exact facts. Pure projectors adapt those
facts to the common facet union.

## Worklist semantics

The durable worklist is an execution contract. Its
manifest and monotonic item transitions are useful because
`flow.unroll`/`flow.item` declare real execution meaning.

Treat this contract as worklist-specific:

```ts
interface WorkflowWorklistFacetProjection {
  kind: "worklist";
  facetId: string;
  title?: string;
  status: "active" | "completed" | "failed";
  settledCount: number;
  totalCount: number;
  activeOrdinal?: number;
  omittedBefore: number;
  omittedAfter: number;
  items: readonly {
    ordinal: number;
    key: string;
    label: string;
    status: "pending" | "active" | "completed" | "failed" | "skipped";
    updatedAt: string;
    endedAt?: string;
  }[];
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
}
```

Do not put experiments, arbitrary status cards, or future domain state into
the worklist tables. Use worklist terminology throughout this contract, its
durable records, and its projections.

The public authoring API can remain `unroll` and `item`. It declares work and
ordering, not layout.

## Experiment semantics

### Authoring contract

Measurement and settlement already provide strong host-owned semantics:

- a pinned evaluator and environment;
- normalized metric policy and sampling;
- an immutable measured checkpoint;
- baseline and accepted-reference identity;
- observations and policy evaluation;
- accepted or rejected disposition;
- exact rollback evidence; and
- state and receipt hashes.

The missing authored fact is a semantic account of the attempted change.
Replace the presentation-shaped `learned` field with a bounded report:

```ts
await flow.settleExperiment({
  measurement,
  disposition: "accepted",
  report: {
    hypothesis: "Fewer parser allocations should reduce p95 latency.",
    intervention: "Reused token buffers in the hot parse path.",
    conclusion: "Latency improved without violating the memory guardrail.",
  },
});
```

The baseline has no intervention:

```ts
await flow.settleExperiment({
  measurement: baseline,
  disposition: "accepted",
  report: {
    conclusion: "Established the immutable host-measured baseline.",
  },
});
```

These fields are audit evidence:

- `hypothesis` states the expected causal effect;
- `intervention` states what was changed for this measurement; and
- `conclusion` states what was learned after host evaluation.

For a non-baseline settlement, all three fields are required. For a baseline,
`conclusion` is required and the other two are absent. Each field is bounded
and validated as safe text. The runtime-generated evaluation summary remains
separate and must not be duplicated as trusted authored evidence.

The settlement result and its artifact must contain the normalized report.
The report participates in the settlement semantic input, identity, and
receipt. Do not infer it from a preceding agent result.

### Shared durable contract

Move measurement and settlement result types, codecs, and history reduction
out of the effect implementation into one experiment-domain module. Both
execution and projection must consume the same validators and reducer.

A completed measurement result must be self-describing. In addition to its
existing hashes and observations, it must carry the bounded normalized metric
definitions needed to interpret those observations:

- output ID and title;
- role: primary, guardrail, or observe;
- direction;
- unit and numeric representation;
- aggregation and sampling;
- target or improvement policy; and
- guardrail reference and limits.

The overview projector must not open artifact bodies or reconstruct policy by
guessing arbitrary invocation fields. Full per-sample command evidence can
remain in artifacts and inspector pages.

Metric formatting semantics must be made exact in the metric contract before
rendering. Raw finite values and declared units remain authoritative. A
renderer must fall back to a plain value plus its exact unit rather than
guessing whether a value is milliseconds, seconds, a ratio, percentage
points, bytes, or another scale.

The normalized policy evaluation participates in measurement identity. The
shared history reducer also recomputes it from the metric definitions,
observations, measured checkpoint, admitted write paths, baseline, and
current accepted reference. Any mismatch is protocol corruption; projection
must not trust a persisted verdict by itself.

### Lifecycle reduction

The experiment reducer pairs measurements and settlements by their durable
IDs and enforces the protocol already required by execution:

1. The first measurement is the baseline.
2. The baseline can only be accepted.
3. At most one measurement is awaiting settlement.
4. A settlement immediately settles its linked latest measurement.
5. An accepted candidate must be policy-acceptable.
6. A rejected candidate retains its measured evidence and binds an exact
   restoration receipt.
7. The latest accepted measurement is the current best reference.
8. Target completion is true only when the current accepted best reached the
   target.

For a rejection, receipt presence is insufficient. Execution and projection
derive the expected receipt from the retired workspace-replacement record,
its resulting generation authority, and its source and target physical
checkpoints. The reducer compares those checkpoint identities and hashes with
the rejected measurement and accepted reference, then compares the derived
receipt with the settlement result. Any mismatch is protocol corruption.

The UI must distinguish these states:

| State | Meaning |
| --- | --- |
| measuring baseline | baseline measurement operation is active |
| settling baseline | baseline measured and settlement is active or pending |
| measuring | candidate checkpoint is being measured |
| settling | candidate measured and disposition is being committed |
| accepted | candidate became the new accepted best |
| rejected | candidate was measured and the prior best was restored |
| failed | measurement or settlement failed |
| stopped/cancelled | execution was interrupted without a disposition |

Rejected is a normal experimental result, not a workflow failure. It must not
use failure wording or error styling.

A failed agent before the next measurement is not an experiment failure under
the current protocol. It remains a generic failed operation. The runtime has
no durable experiment boundary at that point, so the UI must not invent one.

### Experiment facet

The experiment projector should expose a model equivalent to:

```ts
interface WorkflowExperimentSeriesFacetProjection {
  kind: "experiment-series";
  facetId: string; // Derived from the baseline operation authority.
  status: "active" | "completed" | "failed" | "stopped";
  updatedAt: string;

  metrics: readonly WorkflowExperimentMetricProjection[];

  baseline?: WorkflowExperimentObservationSetProjection;
  best?: WorkflowExperimentObservationSetProjection;
  latest?: WorkflowExperimentObservationSetProjection;

  counts: {
    candidates: number; // Excludes the baseline.
    accepted: number;
    rejected: number;
    failed: number;
    active: 0 | 1;
  };

  targetReached: boolean; // State of the accepted best, not any rejected row.

  active?: {
    state: "measuring" | "settling";
    measurementOperationId: string;
    settlementOperationId?: string;
    completed?: number;
    total?: number;
    updatedAt: string;
  };

  entries: readonly {
    ordinal: number;
    state:
      | "accepted"
      | "rejected"
      | "failed"
      | "stopped"
      | "cancelled";
    measurementId?: string;
    experimentId?: string;
    measurementOperationId: string;
    settlementOperationId?: string;
    report?: {
      hypothesis?: string;
      intervention?: string;
      conclusion: string;
    };
    observations?: WorkflowExperimentObservationSetProjection;
    evaluation?: {
      acceptable: boolean;
      targetReached: boolean;
      scopeValid: boolean;
      summary: string;
      violations: readonly string[];
    };
    failure?: { summary: string; operationId: string };
    startedAt: string;
    endedAt?: string;
  }[];

  omittedBefore: number;
}
```

The exact public TypeScript names may differ. The semantic requirements do
not.

`baseline`, `best`, `latest`, active state, exact counts, and recent entries
are separate so truncation cannot make a summary false. Observation
projections should contain aggregate values and bounded sample summaries.
Full raw samples remain available through evidence inspection.

The current protocol permits one sequential proposal experiment series in a
run. Do not fake support for multiple independent series by grouping on
source names. If multiple series become a real requirement, add explicit
runtime-owned series identity to the measurement protocol first.

## Host-effect progress

Agent telemetry cannot report progress for a host measurement command.
Introduce a generic latest-progress record for host effects:

```ts
interface WorkflowEffectProgressProjection {
  operationId: string;
  message?: string;
  current?: number;
  total?: number;
  updatedAt: string;
}
```

The effect adapter reports progress through its trusted runtime context. A
workflow author cannot write these records directly.

Progress is observability, not semantic authority:

- it does not participate in semantic keys, call keys, result hashes, or
  replay decisions;
- updates are bounded, validated, and persisted atomically;
- each update wakes live projections;
- terminal result and failure records remain authoritative;
- stale progress never changes a terminal outcome; and
- replay may reproduce the terminal facet without reproducing intermediate
  progress updates.

The measurement adapter reports zero completed invocations before sampling,
then updates after every warmup or measured sample. `current` means completed
invocations and never exceeds `total`. The experiment projector may combine
this with trusted sampling policy to describe warmup and sample progress.

Keep this mechanism generic so commands and future host effects can use it.
Do not turn it into a workflow-authored UI event channel.

## Projection rules

### One reducer per semantic protocol

Use small pure reducers over validated records:

- a worklist reducer for manifest and item state;
- an experiment reducer for measurement and settlement history; and
- the existing generic reducers for execution, structures, agents, and
  attention.

Do not create built-in result adapters. Do not duplicate baseline, best,
target, or disposition logic in UI files.

### Snapshot coherence

All parts of a run projection must be read from one coherent database
snapshot. The projector must never combine an old operation list with a new
settlement or progress record.

For the same durable snapshot, projection output must be byte-stable apart
from explicitly live elapsed-time formatting performed by the renderer.

### Bounds and truncation

Facet projection must have independent limits inside the existing global
projection bound.

For experiment series:

- exact counters cover all durable entries;
- baseline and best are always retained when valid;
- active state is always retained;
- recent terminal entries form a bounded tail;
- `omittedBefore` reports every omitted terminal entry;
- reports are bounded before projection;
- byte-pressure reduction removes old entry detail before reference state;
  and
- removal is always reflected by an omission count or detail-omitted marker.

For worklists, retain the active worklist and a bounded recent tail.
`worklistFacetOmittedCount` reports every worklist outside that retained
window.

The projector must use bounded indexed reads for semantic records. It must
not load an unbounded operation history or artifact corpus to render an
overview.

Malformed or contradictory semantic evidence must fail closed. The run
should expose an explicit projection/corruption issue and omit the invalid
facet rather than guessing a plausible history.

### Evidence links

Every facet entry keeps its source operation IDs. Expanded and console views
can use those IDs to open the existing operation, artifact, checkpoint, or
event inspector. The facet itself is not a second evidence store.

## Rendering

### Shared renderer

Tool receipts and the workflow console must use the same semantic facet
formatters and status rules. Surface-specific code may choose density and
line budget, but it must not recompute domain state.

A suitable internal boundary is:

```ts
renderWorkflowFacet(facet, {
  width,
  density: "headline" | "compact" | "detailed",
  lineBudget,
  theme,
}): readonly string[]
```

Layout belongs entirely here. Facet types contain no color, icon, width,
column, sparkline, or visibility fields.

### Width awareness

The current width must be available when semantic lines are constructed.
Prebuilding a wide table and relying on text wrapping is not sufficient.

Every rendered line must:

- fit its requested visible width after ANSI styling;
- use terminal-cell width rather than string length;
- sanitize control and bidi characters;
- truncate explicitly with an ellipsis;
- remain understandable without color; and
- avoid splitting identifiers or numeric units where practical.

Components may cache by projection version and width. A resize must rebuild
the layout.

### Responsive experiment view

The renderer should preserve information in this order:

1. primary metric;
2. active state or terminal disposition;
3. baseline, accepted best, and gain;
4. target state;
5. guardrails;
6. observed metrics;
7. recent experiment reports and trend;
8. evidence hints.

At narrow widths, show stacked summaries:

```text
● Measuring candidate 3 · sample 4/7
  latency  12.8 ms → 10.9 ms  −14.8%
  2 accepted · 1 rejected
```

At medium and wide widths, show one compact comparison row for baseline,
latest, best, and gain. Do not stretch a small comparison across the terminal
to imitate a table. Follow it with the recent experiment ledger. A
primary-metric sparkline can follow when retained history makes it useful.

Overview cards use semantic content as their inner heading because the tool
shell already names the workflow. Section labels use ordinary title case;
schema-role labels and zero-valued disposition counters do not become visual
headings.

Sparklines are optional presentation derived from bounded aggregate
observations. They never become durable facts.

### Surface policy

Generic tool receipts without a semantic facet remain small:

- run identity and status;
- current structural or operation headline, or the latest completed structure
  when the run is complete;
- one progress line when useful; and
- attention when action is required.

The final update must not replace useful completed topology with a bare
lifecycle fallback merely because no operation remains active. A completed
generic structure stays within the ordinary three-line receipt budget:

```text
✓ Packages 3/3 · a1b2c3d4 · 42s
  14 operations
```

When lanes contain explicitly titled child operations, a completed structure
may use the detail line for the first two distinct lane titles followed by an
exact `+N more` count. This exposes useful authored labels without treating
lane keys as domain data. Narrow rendering may truncate the detail line
explicitly; expanded and console execution views retain the titled
operations.

If no completed structure is retained, the receipt falls back to run
lifecycle and operation count as before. Expanded receipts may add bounded
recent operations and the evidence hint; retaining a structure does not
increase the generic receipt budget.

Semantic facets are evidence summaries, not ordinary tool chatter. Their
default receipt is open up to a bounded line budget:

- a retained worklist shows every projected item, including the active item;
- an experiment shows its metric policy, disposition, counts, comparisons,
  target, and retained recent reports while they fit;
- a large facet shows a bounded important window and an explicit exact
  omission instead of silently collapsing to a headline; and
- every bounded semantic receipt names the `/flow open` drill-down.

Global tool expansion raises the semantic line budget and then adds bounded
recent generic operations and raw evidence identities. It must not be
required to see an ordinary small worklist or a baseline-only experiment. No
line-budget cut may be silent.

The workflow console provides the detailed facet view, generic execution
tree, live agents and host effects, failures, and evidence drill-down. It can
scroll rather than silently increasing overview projection size.

Detached interactive runs use a stable live widget while active. Their
terminal event clears that widget and queues a triggered follow-up for the
model with the bounded workflow result. The follow-up uses Pi's custom-message
surface and explicitly labels its direction to the model. It waits for
current agent work to settle, but it must not wait for another user prompt.
Delivery deduplication uses the persisted custom message itself, so a queued
but undelivered follow-up can be retried after restart. Legacy deduplication
entries remain hidden.

Headline selection is semantic and deterministic:

1. required human attention, failure, or semantic projection corruption;
2. the facet owning the current operation;
3. active worklist or experiment progress;
4. the latest retained semantic facet;
5. enclosing active parallel/map structure;
6. current generic operation; and
7. the latest completed parallel/map structure when the run is completed;
   and
8. run lifecycle fallback.

Operation titles and descriptor bindings can improve labels after the
semantic view has been selected. They cannot select the view.

## Replay, restart, and failure

Semantic facets are projections of current-run durable records. Restarting
the coordinator must reproduce the same baseline, best, entries, counts,
reports, and dispositions.

If execution stops between a completed measurement and settlement, the facet
shows that measurement as awaiting settlement. It must not classify it as
accepted or rejected.

If rejection restores the accepted checkpoint, the facet's `best` state and
the runtime's current workspace state must agree. A mismatched restoration
receipt is corruption, not a warning that the renderer may ignore.

Interrupted progress can be stale after a crash, but the operation's durable
terminal state always wins. A failed measurement remains a failed
measurement even if its last progress record says `7/7`.

Structural titles remain presentation metadata across restart and replay.
Re-entry matches a structure using its durable operation and semantic input,
not a proposed replacement title, and preserves the title recorded when the
operation was first claimed.

## Implementation boundaries

The implementation should proceed in this order:

1. Extract the experiment result codecs and history reducer from
   `src/proposals/experiment-effects.ts`.
2. Make completed measurements carry normalized metric definitions.
3. Replace `settleExperiment.learned` with the semantic report and update the
   built-in optimizer.
4. Add generic host-effect progress persistence and measurement updates.
5. Add the closed facet union to `src/projection/types.ts`.
6. Project worklist and experiment facets in
   `src/projection/run-projection.ts` from validated durable facts.
7. Rebuild `src/ui/workflow-run-presentation.ts` around generic execution
   plus typed facets.
8. Add one width-aware facet renderer shared by
   `src/ui/flow-tool-renderer.ts` and `src/ui/workflow-console.ts`.
9. Use worklist terminology throughout the durable contract and projection.
10. Add focused contract, projection, restart, truncation, and rendering
    fixtures.

Do not mix the semantic reducer into TUI code. Do not make artifact reads
part of normal overview rendering.

## Acceptance criteria

The UI architecture is complete when all of the following hold:

1. An arbitrary user workflow with only agents and commands gets a useful
   generic execution view.
2. A user workflow using measurement and settlement gets the same experiment
   view as the built-in optimizer.
3. No projector or renderer checks a workflow ID, workflow name, prompt,
   source variable, or arbitrary result field.
4. `unroll` remains a durable worklist and is not used to fake emergent
   experiments.
5. A measuring baseline renders before its result exists.
6. Live warmup and sample progress updates without waiting for operation
   completion.
7. A completed baseline renders normalized metric names, values, units, and
   sampling.
8. Accepted experiments update the accepted best and gain.
9. Rejected experiments retain their measured values, show normal rejection,
   and leave best unchanged.
10. Target reached is derived from the accepted best only.
11. Guardrail violations remain visible in the experiment evaluation.
12. A failed measurement and a failed settlement render as failures with
    evidence links.
13. A stopped or cancelled measurement is not mislabeled as rejected.
14. A candidate agent failure before measurement remains a generic operation
    failure.
15. Restart between measurement and settlement reproduces an awaiting-
    settlement state.
16. Restart after rejection reproduces the same best state and disposition.
17. Replayed durable measurements do not duplicate experiment counts.
18. Truncated history preserves exact counts, baseline, best, active state,
    recent entries, and explicit omission.
19. Projection does not read artifact bodies and stays inside its byte bound.
20. Malformed result formats, broken measurement links, and contradictory
    dispositions fail closed.
21. Collapsed, expanded, console, active, completed, and failed fixtures
    render correctly at 40, 72, and 120 columns.
22. Every ANSI-rendered line fits its terminal width.
23. Rejected experiments do not use error styling.
24. Metric values never lose or silently invent their unit or numeric scale.
25. Tool receipts and console views agree on status, counts, baseline, best,
    and target state.
26. A completed generic run retains its latest completed `parallel` or `map`
    title and exact lane progress instead of degrading to a bare lifecycle
    receipt.
27. Structural titles remain labels only and do not change operation semantic
    identity or replay matching.

## Non-goals

- Inferring arbitrary business meaning from TypeScript or JSON.
- A workflow-authored dashboard or layout language.
- Built-in-specific result adapters.
- Unlimited experiment tables or full logs in tool receipts.
- Treating presentation metadata as replay authority.
- Treating `map` lanes as worklist items merely to retain terminal progress.
- Classifying pre-measurement agent work as an experiment without a semantic
  experiment boundary.
- Migrating old internal presentation projections or run databases.

## Deferred experiment scope

A first-class `flow.experiment(...)` scope is justified only if execution
must own semantics before measurement, such as:

- checkpointing before intervention;
- associating nested operations with one experiment;
- rolling back when an intervention agent fails;
- enforcing exactly one terminal disposition; or
- recovering and continuing after an experiment-local crash.

If those requirements become real, add the scope as an execution primitive
with those invariants. Do not add it only to label a row in the UI.

## Completion

The desired end state is small and legible:

- generic execution works everywhere;
- explicit semantic protocols produce rich typed facets;
- durable domain reducers are shared by runtime and projection;
- renderers are responsive and presentation-only; and
- no workflow receives privileged UI treatment because of its identity.
