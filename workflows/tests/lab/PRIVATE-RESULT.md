# Private workflow result delivery

The normal caller now reads private completion without reopening private
execution SQLite or rewriting the original admission database.

## Boundary

`private-run-publication.ts` publishes two bounded canonical JSON records under
`/var/lib/pi-workflows/bindings/<runId>.presentation/`:

- `start.json` binds the run ID to the hash of the original admitted run record.
- `terminal.json` binds to that start and contains the semantic outcome.

The root launcher holds the publication directory. It publishes completion only
after private execution has returned from checkpoint association checks and
SDK, inference, finalizer and semantic-continuation group drain. It exports no
database, operation rows, checkpoint permission or physical path.

The directory is root-owned, group 1000, mode `0710`. Files are root-owned,
group 1000, mode `0440`, with one link. Fixed one-shot staging names and atomic
renames expose complete records. Files are synced before publication and their
directory afterward. Partial staging is retained, not overwritten or retried.
The reader opens root-controlled ancestry with Linux `O_PATH`, then checks
ownership, modes, file type, link count, the 1 MiB bound, canonical encoding and
the original-admission/start associations.

These are **presentation records, not authorization**. The explicit disposition
is `semantic-result-not-workspace-acceptance`. The raw catalog remains an
admission/evidence reader; replay, deletion and settlement cannot obtain new
authority from a displayed completion.

## Normal interface

`WorkflowNamedService` uses this presentation for awaited results, async
notifications, notification restoration, lists and inspection. The console
uses the same service for summaries and detail, so unchanged public SQLite
does not hide a private completion. The inspector and receipt show a bounded
result preview; the normal tool return preserves the full published JSON value,
including `null`, `false`, zero and empty strings.

If no terminal publication exists, the reader checks the service and rereads
publication across service exit. An inactive run without a result is presented
as `waiting`, with `private-run-reconciliation-required` and `retryable: false`.
No private run is automatically relaunched by either the awaited caller or its
notification watcher. Malformed publication refuses rather than falling back
to the unchanged queued database.

Detailed operation/evidence pages remain private and are explicitly unavailable.
This change does not implement private pause/resume/stop controls, checkpoint
replay, deletion, general interrupted-state recovery or multi-agent execution.

## Validation

Local project and flow typechecks, release build and **372 unit tests** passed.
The 30 publication/caller tests use real files, original SQLite, catalog,
public invocation wait/result behavior, notifications and console presentation;
root metadata and launch are modeled. They cover exact output, missing or
partial publication, service-exit races, foreign identities, altered modes,
symlinks, hard links, truncation, oversized output and refusal to relaunch.

Guest tests:

- `private-result-publication.lab.ts`: **4 passed**, exercising actual root,
  UID-1000 and UID-2000 permissions. UID 1000 reads but cannot forge the result;
  UID 2000 cannot read it. Neither can read private execution storage.
  Admission and semantic outcomes are explicitly modeled in this suite.
- `private-launcher.lab.ts`: **9 passed**, using actual materialization, a
  genuinely sealed guest release, real SDK reads, production host inference
  against localhost HTTP, capture, finalization and semantic continuation.
  After each command/service case, a separate UID-1000 process uses the normal
  caller's wait/result methods, list and inspection against the unchanged
  original database. It returns the authored answer on both success paths and
  reconciliation on all seven interruption paths, with zero relaunches.

The successful ordinary-reader results were:

- command: `Audited: sample_8a3f3dd1 = 152119`;
- service: `Audited: sample_0e66ea27 = 225027`.

Both were independently compared with the actual nested project files.
The full lifecycle ran on a fresh reflink copy of a detached disposable lab
filesystem. No disk was formatted. The original image's before/after hashes
match; the copy was unmounted and detached, and issued groups drained.

Source archive:
`sha256:77f2737fc2b09fd9f70cad80a1eed28240a214d0eb155f1b6688d0685530ae1f`.
Permission-test evidence:
`sha256:cb6a83e3f4dc8e46f2aa5376880a3f47115282ba17d77cc7fc4e34b430bbe0e4`.
Lifecycle evidence:
`sha256:2f189696339be82183f72cd1c8b5fbfa13c0a5f79b3b893fb04e2ca42c7f1973`.
Archives are under
`~/.local/share/pi-kernel-lab/experiments/private-result-77f2737fc2b09fd9f70cad80a1eed28240a214d0eb155f1b6688d0685530ae1f/`.

An earlier permission fixture failed because `/lab/scratch` has group-writable,
setgid ancestry. The root-custody check correctly refused it. That evidence is
retained separately; the successful fixture uses a fresh root-controlled path.

Two pre-existing validation scripts still fail: `production-smoke.mjs` expects
the retired launcher's startup response, and `source-audit.mjs` expects run
database format 13 rather than 15. Both scripts are byte-identical to the
preceding host-inference archive; this change does not repair them.

All guest results remain `productionAdmission: false`. No live provider,
real credential, main-session workflow, host installation or Pi reload was
used. Actual tool registration through an installed host release, live
authentication, verification, acceptance and settlement remain separate work.
