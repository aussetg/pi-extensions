# Private agent resources and tools

This records the sequential resource/tool milestone. The current scoped path
and per-worker host authority are documented in
[Private concurrent scopes](PRIVATE-CONCURRENT-SCOPES.md).

The sequential private SDK path supports different admitted **model-only
capsules** across roles and mediated `web_search`. The read/research tool set
is connected: `read`, `ls`, `find`, `grep`, `bash` and `web_search`.

This records the resource/tool connection for read-only agents.
[Private writable agents](PRIVATE-WRITERS.md) now adds sequential write execution,
not the five built-ins' remaining lifecycle.
[Private structured control](PRIVATE-STRUCTURED-CONTROL.md) adds worklists and
serial read-only lanes. Concurrent SDKs, writable forks, extension capsules,
reviewed command effects, measurement and settlement remain blocked.
A working agent `bash` tool is not `flow.command` support.

## Resources

Private intake copies 1–64 bounded capsule directories, each containing only
`manifest.json` and `models.json`. Names, ownership, modes, single-link files,
sizes and copied hashes are checked. Extension trees refuse.

The owner mounts the collection read-only. The unprivileged executor selects
`/runtime/capsule/<capsule-id>` from the admitted binding, verifies its manifest,
and checks the model against the exact route. The SDK accepts only the fixed
single-capsule mount or the exact hash-derived collection member, never an
arbitrary resource path. Different roles may share a capsule.

Host inference still validates every original admitted model/thinking pair and
requires the host catalog to match before using its credentials. Neither a
worker request nor its SQLite database introduces a model or endpoint.

## Research

The authenticated SDK tool protocol checks execution identity and research
permission. Its mediator forwards the issued static binding and bounded query
through the existing opaque mailbox. The separate UID-1000 host process checks
that binding against the **original admission's exact tool descriptor**.
An arbitrary supplied hash cannot grant research access.

Root still relays bytes only. The host process performs the fixed Kagi search
read; it does not execute model-returned tools, shell commands or authored code.
The SDK has no direct sockets or provider credentials.

Limits:

- 50 combined inference/search transport calls per run, not per agent.
- A separate durable allowance of 20 searches, stopping after two consecutive
  failures; 15-second search timeout; 1 MiB frames.
- Search reservations are synced before credentials or HTTP. Partial attempts
  refuse replay. Complete identical requests can replay without another search.
- Cancellation persists, checks again before delivery, and aborts HTTP.
  Errors are sanitized. Late cancelled responses are not delivered.
- Only the fixed Kagi URL is used in production. Redirects refuse. The HTTP
  body is streamed with an 8 MiB bound before result normalization.

Search fees are not included in the existing $0.05 **inference** estimated-cost
stop. The search request allowance is a count bound, not a currency budget.

### Host configuration

Provision the ordinary user's mode-`0600`, single-link file
`<agentDir>/kagi.json`, shared with the interactive search tool:

```json
{"apiKey": "<Kagi API key>"}
```

The host reads this file only after dropping privilege and reserving a search.
It is never copied into admission, capsules, SDK mounts or journals. Missing
configuration refuses. The native bootstrap still clears its environment:
setting `KAGI_API_KEY` alone does **not** configure this private path.

An optional `baseUrl` accepts only `http://localhost:<port>/api/v1` and equivalent
loopback addresses for isolated lab fixtures. It is host configuration, never
a workflow argument or search payload.

No real configuration or credentials were created during this work.

## Shell boundary

Pi's built-in `bash` tool uses detached sessions and process-group cancellation.
The SDK-only syscall profile now permits those operations and changing working
directory. Positive signals and explicit negative group targets use the private
PID namespace. `kill(0)`, broadcast `kill(-1)` and the minimum signed PID value
remain denied, including alternative high-word encodings.

Session changes cannot leave the held cgroup. The owner still drains the whole
tree before capture or releasing custody. Credential/namespace changes,
direct sockets, mounts, physical snapshot ioctls and read-only project writes
remain denied. The finalizer's narrower signal policy is unchanged.

## Validation and retained evidence

Local checks passed: **400 unit tests**, project/flow typechecks, release build,
production smoke and source audit. The unit suite covers original tool binding
authority, budgets across reopening, partial reservations, cancellation races,
sanitized errors, limits and endpoint policy. It also evaluates the actual
native SDK filter without installing it or sending signals.

The profile matrix checks every role used by the five built-ins. This includes
the implementer's `edit`/`write` descriptors, **not writable execution**.

The final immutable VM source passed **24 cases**:

- **16 connected lifecycle cases**, including three different model capsules,
  real SDK tool calls, shell timeout, research cancellation and host-process
  SIGKILL during a reserved search.
- **4 native inference cases**, including concurrent role requests, cancellation
  and provider-process death.
- **4 publication/custody cases** through the ordinary reader.

The resource case runs auditor → researcher → synthesizer. Its 19 host frames
contain 18 model requests and one search. Actual tool results carry a randomly
generated project value through three captures to normal caller delivery.
The researcher uses a different model with `high` thinking; the synthesizer
retains its narrower tool set. The shell checks denied writes, sockets,
credential changes and broadcast signals while allowing its own process-group
lookup. Search cancellation records `cancelled`; host-process death retains an
incomplete reservation without a successful result.

`tool-verification.json` independently checks every capsule file hash, admitted
model/thinking pair, request/response hash association and the HTTP/tool evidence.
Every lifecycle case preserves the public databases and refuses relaunch.

Source:
`sha256:01cfdf4d7d0572d371094e13067da770b92178646d85d566730f44d61ee855e3`.

| Archive | SHA-256 |
| --- | --- |
| Lifecycle | `1c48a3dbb2b730cc9bb398bc590aed5b2710fae23b448e095ee9308570de2009` |
| Native transport | `254bbb56005b3c2d39fa5384afe3904629e145c14a3c505af6493c941cb6e11c` |
| Publication/custody | `7cd7b3c0207c0677804e2423828adee8d5c6c77dda649b5b72faa4ca9ec9403b` |

Evidence is retained under
`~/.local/share/pi-kernel-lab/experiments/agent-resources-01cfdf4d7d0572d371094e13067da770b92178646d85d566730f44d61ee855e3/`.
Drivers: `private-result-check.sh`, `private-host-tools-check.sh` and
`private-result-lifecycle-check.sh` in this directory.

Failed sources and evidence remain separately sealed:

- `e3a8e7d3dff7`: the old workspace capability check rejected mediated research.
- `e17afa7ac107`: the SDK shell returned `spawn EPERM`; its detached session and
  working-directory operations were absent from the syscall policy.

All results remain `productionAdmission: false`. The VM exercises the project's
pinned SDK dependency, version 0.83.0; this does not establish installed Pi
0.85.1 host admission. HTTP/SSE uses only localhost and dummy credentials.
No host installation, Pi reload, disk formatting or live-provider call occurred.
All test images are detached, no SDK/inference worker remains, the three
pre-existing BPF links are unchanged, and VM networking is disabled.
