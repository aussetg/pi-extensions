# Private writable agents

This records the sequential writer milestone. The current process layout,
concurrent writers and full filesystem mounts are documented in
[Private concurrent scopes](PRIVATE-CONCURRENT-SCOPES.md).

Sequential private execution now supports `access: "write"` agents mixed with
read-only agents. Writers edit the same held working tree across epochs. Each
finished agent has a distinct immutable capture, finalized evidence and one-shot
semantic continuation.

**This is execution support, not settlement or application.** Writer workflows
finish agent execution with public status `waiting`, reason
`private-proposal-awaiting-settlement`, and `retryable: false`. The authored
output is retained as `reason.semanticResult`, not reported as workflow success.
Read-only workflows still deliver their normal completed result.

This milestone's evidence is sequential. Subsequent
[structured-control evidence](PRIVATE-STRUCTURED-CONTROL.md) adds writer
worklists and serial read-only lanes, not writable branch forks or settlement.

## Authority and exposure

`private-agent-access.ts` derives a bounded selector from the original private
invocation and static resources. It validates the resource surface and binding
hashes. A worker supplies a descriptor site and binding selector; neither a hash
alone nor a worker-reported access mode grants permission.

The launcher consumes one selection per native epoch:

1. Start the SDK/control namespace with `/workspace` read-only.
2. Freeze the entire issued cgroup when its input request arrives.
3. For a writer, recheck held W's quota membership, the unchanged 4 GiB exclusive
   limit, synchronized accounting and the 1 GiB filesystem emergency reserve.
4. Persist `writer-storage.json` for writers and `agent-access.json` for every
   agent, binding the issuance, original admission, descriptor, access and W.
5. Publish bounded read-only incoming evidence.
6. Send the private native owner a one-shot read or write thaw command.

Only the write command clears `MOUNT_ATTR_RDONLY` on the exact held project
mount. The native owner checks its device/inode identity while the group is
frozen. It preserves idmapping, `nosuid`, `nodev` and `noexec`. Repeated grants,
invalid transitions and channel loss consume the scope and drain the group.
Finalizers have no write-grant command.

**Write scope is the whole primary private project**, not caller-selected
subpaths. No ancestor siblings, live project, baseline, previous capture,
credentials or runtime files become writable. Per-path optimization constraints
are not supplied by this feature; measurement workflows remain blocked.
The clean importer omits original root Git metadata rather than exposing the
live index. Auxiliary-root grafts and extension capsules are not connected here.

SDK/control processes remain UID/GID 2000 with no supplementary groups, all
capability masks empty, no-new-privileges and the existing syscall restrictions.
The separate UID-1000 host process retains inference/research credentials.
Authored control and execution SQLite remain unprivileged private working data,
not physical authority.

## Capture and failure

The owner retains W and its leases until whole-group absence is established,
including detached shell descendants. Captures bind the agent-access record,
issued group, previous capture and quota membership of every accumulated object.
Later SDK-capable continuations see current W initially read-only; finalizers
see immutable captures.

Cancellation, native-owner death, quota drift or failed finalization cannot
restart an agent, replace a public database or authorize acceptance. Captures
remain `captured-not-accepted`. The existing 64-epoch, 50-host-request, inference
cost, process, memory and time bounds remain in force.

The storage test changes the disposable run's quota limit and proves refusal
before write exposure. It does not fill a filesystem or establish detection of
every transient, worker-handled `EDQUOT`. Complete proposal inventory,
verification, settlement, application, structural fork/join, reviewed command
effects and measurement remain separate work.

## Validation

Local checks passed: **402 unit tests**, project/flow typechecks, release build,
production smoke and source audit.

The final immutable source passed **25 VM cases**:

- **5 writer cases:** writer → read-only reviewer → writer; cancellation with
  a detached mutator; native-owner death with that mutator; interruption during
  finalization; and changed quota authority before write exposure.
- **16 existing lifecycle cases:** sequential read agents, per-role resources,
  actual inspection/research tools, cancellation, service completion and
  interruption, altered issuance and consumed-attempt refusal.
- **4 publication/custody cases** through the ordinary result reader.

Actual SDK `write`, `edit` and `bash` calls create, modify, rename and delete
private files. Later agents inspect those changes and mounted prior evidence.
Assertions check the three captured file states, read-only reviewer denial,
unchanged baseline/live project/public databases, stopped heartbeat writer and
refused relaunch. `writer-verification.json` independently verifies original
binding hashes, access grants, checkpoint predecessors, quota receipts and
the public settlement wait.

Source:
`sha256:bf8e8f8da5ed69d7fd9b5497999ce0364a5a6912d2facb90125200d78524c44d`.

| Archive | SHA-256 |
| --- | --- |
| Lifecycle | `320412a78459b28412018e01abd12d752d949d7b560ae9cf9a03834dc1dc92ee` |
| Publication/custody | `dd5bc3e76c5d5d8bc4fbb98ad6a7f10a20ebdefb0d626178ff84046c48263c24` |

Evidence is retained under
`~/.local/share/pi-kernel-lab/experiments/writable-agents-bf8e8f8da5ed69d7fd9b5497999ce0364a5a6912d2facb90125200d78524c44d/`.
Drivers: `private-result-check.sh` and `private-result-lifecycle-check.sh`.

Earlier immutable attempts remain retained. `5bbf33b00f61` incorrectly expected
exit zero for the intended settlement wait. `48994350e495` passed the existing
20 lifecycle cases but its new quota fixture used the kernel's numeric qgroup
ID where the CLI required `level/id`. Both were fixture failures, not successful
full-suite runs. A missing driver argument failed before source extraction and
is recorded separately.

All results remain `productionAdmission: false`. The VM uses pinned SDK 0.83.0,
localhost scripted HTTP and dummy credentials, not installed Pi 0.85.1 admission
or live-provider validation. No host installation, Pi reload or formatting
occurred. Test images are detached, SDK/inference workers are absent, the exact
BPF program/link baseline is unchanged, and VM networking is disabled.
