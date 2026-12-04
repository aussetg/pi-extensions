# Multi-role inference: implemented, workflow lifecycle still restricted

Full private execution of the five enabled built-ins is **not implemented**.
These inference tests did not establish multi-agent semantic execution.
[Private concurrent scopes](PRIVATE-CONCURRENT-SCOPES.md) now run agents on the
scoped path. [Writable-agent execution](PRIVATE-WRITERS.md) is also connected.

## Implemented

- Host policy v2 derives exact model/thinking pairs from every original admitted
  agent binding. All capsule, route and binding hashes are checked, including
  bindings that a particular request does not use. Duplicate pairs collapse.
- Every endpoint is checked before credentials are accessed. A request cannot
  combine a model from one admitted pair with thinking from another.
- Response validation uses the requested model, not any model admitted to the
  run. All roles share one durable budget; reopening it cannot reset usage.
- The root relay queues overlapping calls without interpreting their contents.
  It copies buffers at admission, enforces the existing 50-call limit, and
  serializes transport. Queued cancellation fails closed. Shutdown rejects and
  drains pending calls before returning.
- Production smoke and source audit now check the private launcher's current
  refusal response and run database format 15.

The model authority is still original admission. Inference credentials remain
in the separate unprivileged host process, outside authored control and SDK
mounts. This does not change checkpoint, replay or application authority.

## Validation

Local checks passed: project and flow typechecks, release build, production
smoke, source audit, and **379 unit tests**. Focused tests include distinct
models sharing a reopened journal, replay without another provider call,
cross-pair rejection, mismatched response models, buffer mutation, concurrent
queueing, cancellation, limits and pending-close drain.

Fresh immutable source in the isolated VM passed:

- **4 native inference cases:** completion, two admitted roles with concurrent
  requests, cancellation, and inference-process death. The two-role case checks
  the actual native host process and durable journal. It does **not** execute
  the multi-agent workflow's semantic control.
- **4 publication/custody cases:** completed, interrupted, unreturned, and
  wrong-mode records.
- **9 existing single-agent lifecycle cases:** direct and service completion,
  setup failure, SDK/finalizer/continuation cancellation, owner death, service
  stop, and consumed-attempt refusal.

Source archive:
`sha256:409454de306abce206eabfec6832c0ad7d8df14e99a092a824155244349dd694`.
The retained directory is
`~/.local/share/pi-kernel-lab/experiments/multi-role-inference-409454de306abce206eabfec6832c0ad7d8df14e99a092a824155244349dd694/`.

| Evidence | SHA-256 |
| --- | --- |
| Native inference | `d719ba38032884fed665380dfcd4eae9cd40a5ade101ebc1f169a20c580f291f` |
| Publication/custody | `fedb989f2229dbcce163429f2f65a04b0d0bc7486b256868faf6701759d14ec0` |
| Single-agent lifecycle | `de7d7fccb74b7ed5d57809f9090a804309989485cf91c8f9e607b9dcad9464d3` |

The first bundle omitted `systemd/` and failed during build, before privileged
tests. That failure is preserved under source identity
`2529fb8cce153c58b99ddc3bf9ee47df046eb3493c453b88ef7911ba81df47de`;
its source was sealed separately, not repaired in place.

The VM used dummy credentials and localhost HTTP. Results remain
`productionAdmission: false`. No host installation, Pi reload, disk formatting
or live-provider call was performed. No inference or UID-2000 worker remained;
the three existing BPF links were unchanged. VM networking was disabled after
evidence transfer.

## Lifecycle work beyond inference

1. Per-agent private issuance, whole-tree drain, checkpoint, finalization and
   continuation are now connected for sequential read agents; see the linked
   execution evidence above.
2. Sequential writable epochs now have admission-bound access grants and
   owner-numbered captures; see the writable-agent evidence above. Semantic
   records and worker-supplied hashes still cannot authorize another snapshot.
3. Fork/join with independent branch custody, checkpoints and conflict handling.
   Shared inference queueing supplies none of that workspace authority.
4. Original-admission-bound measurement and verification, with unprivileged
   execution and exact candidate identity.
5. Settlement, acceptance, and live-project application for `execute-plan`,
   `goal`, and `optimize`. Intake now permits writer execution, but its result
   stops at a settlement wait. A
   `captured-not-accepted` checkpoint or semantic-result publication cannot
   substitute for acceptance.
6. Connected VM execution of all five built-ins and interruption/replay
   refusals at these boundaries, preserving both private custody and the
   immutable public admission databases.
