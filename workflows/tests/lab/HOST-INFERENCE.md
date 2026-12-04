# Private host inference

`private-launcher.ts` now connects the SDK inference mailbox to production
`ModelRuntime` through a separate, unprivileged host process. There is no
manual response-file responder or credential-delivery fallback.

This records the original inference milestone. The later
[private agent tools](PRIVATE-AGENT-TOOLS.md) connection adds a bounded Kagi
search service in the same unprivileged host process and a combined transport
allowance. It still never executes model-returned tools or authored code.
For the installed OAuth bundle regression, see [sealed host OAuth](SEALED-OAUTH.md).

For multi-role policy, concurrent transport and current validation, see
[Multi-role inference](MULTI-ROLE-INFERENCE.md). General private workflow
execution remains restricted; inference support alone does not remove that
restriction.

## Boundary

- Root verifies release programs, opens the original admitted resources,
  creates a delegated journal and separate cgroup, and relays bounded bytes.
  It does not parse requests, provider messages or the inference journal.
- `workflow-host-inference` receives resources on fd 3, journal on fd 4,
  cgroup on fd 5, and root-selected run limits in argv. It joins the group, clears supplementary groups and all
  capabilities, drops all IDs to 1000, and sets `NoNewPrivs` and parent-death
  handling before executing the fixed release entry. Extra descriptors close.
- Seccomp permits runtime threads but denies process children. This is a
  trusted credential process, **not** a sandbox for authored code. It loads
  neither agent sessions nor tool executors, resources or extensions.
- The entry derives the pinned route from original admission and requires
  the host model catalog to agree. Worker-supplied hashes cannot authorize a
  model or credential destination.
- Authentication and refresh use the host's `auth.json`, `models.json` and
  `models-store.json`. They never enter SDK mounts. Shell-backed credential
  commands cannot run under the no-child profile.
- The owner closes and drains inference before finalization, and on failure.
  Cancellation reaches the HTTP request. Incomplete reservations remain
  consumed; there is no automatic restart with a fresh budget.

## Bounds

One admitted read-only agent. Run limits arrive from root as the fifth native
argument (JSON), derived from `run.safety` in production; this lab passes
50 requests, 120 seconds per request and a $0.05 cost stop. Fixed bounds: two
consecutive failures, 8 MiB frames, at most 32,768 output tokens, further
limited by the model. Estimated cost reaching the stop prevents the **next**
request; it is not an in-flight billing ceiling. Missing usage remains unknown.

Inference uses SSE, no cache retention, no provider retries, one POST to the
exact admitted endpoint, and no redirects. (Prompt caching was enabled after
this validation; see the changelog.) Supported APIs are OpenAI Codex
Responses, OpenAI Responses/completions, and Anthropic messages. Other APIs
refuse rather than silently selecting another transport.

Provider errors are sanitized before journal publication or worker delivery.
The privileged channel discards stderr and treats it as terminal failure.

## Validation

Fresh local checks: typecheck, release build, and **342 unit tests** passed.
HTTP tests use the real `ModelRuntime` against localhost, including tool-call
return without execution, model/route/endpoint tampering, budget accounting,
429/500/redirect handling, and cancellation. Pipe tests cover framing,
overlap, subprocess failure and cancellation.

Guest driver: `tests/lab/host-inference-check.sh`.

- **3 native tests passed:** completion, cancellation and inference-process
  SIGKILL. They inspect actual `/proc` identity/capabilities and group drain.
- **9 connected lifecycle tests passed:** direct command and system-service
  success, setup failure, SDK/finalizer/continuation cancellation, owner death,
  service stop, and consumed-attempt refusal.
- Both success paths invoke the reviewed SDK agent, read the randomly generated
  nested project, privately finalize evidence, and return the authored answer
  through the real semantic engine. The HTTP fixture scripts inference only.
  The project and original public database remain unchanged.

Retained source archive:
`sha256:473fc6fd51cbf36c4a7202f806206efe0a53f8f0638b2990f029e0b90a072670`.
Evidence archive:
`sha256:c1e7e114bd9dedea1896e6c50e0c38c728da669c858bb701990e2e81b60b5171`.
Both are under
`~/.local/share/pi-kernel-lab/experiments/host-inference-473fc6fd51cbf36c4a7202f806206efe0a53f8f0638b2990f029e0b90a072670/`.

Earlier failed revisions remain separate. Besides fixture packaging, custody
and disk-reserve mistakes, native validation caught a real startup defect:
Node's `getgroups()` includes the effective GID even with no supplementary
groups. The entry now checks the kernel's `Groups` field directly.

All guest results are `productionAdmission: false`. They use dummy credentials
and localhost HTTP, not a live provider. No host service was installed. Public
result projection, general multi-agent workflows, live authentication/refresh
and normal-tool settlement are not established by this work.
