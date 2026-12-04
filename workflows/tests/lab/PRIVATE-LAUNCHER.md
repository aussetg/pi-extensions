# Private run-ID launcher

For the later repeated-agent and per-role resource/tool connection, see
[private concurrent scopes](PRIVATE-CONCURRENT-SCOPES.md) and
[private agent tools](PRIVATE-AGENT-TOOLS.md). The single-agent description and
evidence below record the original launcher milestone.

The canonical privileged command and service launch handler now use the same
private backend. This replaces the previous proposal-coordinator launch, not
the ordinary storage-admission route.

## Connected path

1. `privileged-launcher-entry.js --run-id flow_<32 hex digits>` calls
   `launchPrivateWorkflow()` in `src/runtime/private-launcher.ts`.
2. The owner verifies its release and fixed process programs, acquires the
   UID-2000 identity lease, admits the original run by ID, and creates the
   private intake and Q/W workspace.
3. The SDK process executes the actual reviewed workflow unprivileged. It
   reads the nested project and durably yields its agent completion.
4. The owner drains the whole SDK group and captures immutable P.
5. A separately issued finalizer validates completion, transcript and evidence.
6. A third group resumes reviewed control from the saved agent result. It has
   no SDK executor. The owner returns the authored result after its drain.

The service handler uses the native manager's `launch-private` operation to
start that canonical command. The service's root owner lives in `owner/`;
issued worker groups live under its `workers/` subtree. No lab launch callback
selects a process or implements a stage.

The old `launch-coordinator` operation, unused legacy run-binding preparation,
and automatic proposal-cleanup monitor are removed. Historical binding readers
remain for existing evidence and cleanup. There is no prepared-agent fallback.

## Authority and storage

Root handles original admission, held descriptors, leases, cgroups, snapshots
and bounded opaque copies. Root does not interpret the delegated SQLite
database, sessions or evidence. SDK, finalization and semantic continuation
remain unprivileged.

The shared native implementation is now `native/workflow-private-worker.c`
and `native/workflow-private-exec.h`. Historical native probe modes and their
unused entry are not shipped in this implementation. The release build
includes SDK/finalizer worker profiles, the held-descriptor quota entry,
and bundled unprivileged process entries.

Current intake supports one model-only resource capsule: `manifest.json` and
`models.json`. Both are copied and hashed with the original inputs. Extension
capsules refuse. Old intake formats are not migrated.

The project and incoming inputs are read-only; execution, SDK state and SDK
evidence are separate writable mounts. Fresh view modes are set explicitly,
rather than depending on the root service's umask.

## Inference boundary

The shipped SDK entry exchanges bounded opaque requests and responses through
the private `inference/` mailbox. Requests contain model metadata, context and
thinking. Responses contain `requestHash` and `message`; the SDK validates
their association and its pinned model contract.

The owner now relays this mailbox through `HostInferenceChannel` to the
production host-inference process. Native bootstrap drops to UID/GID 1000,
empties groups and capabilities, and denies child processes before loading
`ModelRuntime`. Credentials stay outside the SDK worker and root process.
Model authority comes from the original admitted resource descriptor, not
from request-supplied hashes or model metadata.

The fixture now serves local HTTP/SSE with dummy credentials. It no longer
writes mailbox replies. The production host process performs inference and
the actual SDK performs the reads; the scripted HTTP finish derives only from
those read results. See [host inference](HOST-INFERENCE.md). Complete-path
live-provider validation remains separate.

## Interruption and recovery limits

The native owner retains its inherited leases until its whole issued group is
empty. The outer owner observes native **exit**, not just stdio close, and
independently drains after native-owner loss. Service termination must not
timeout-kill custody holders while a kernel-blocked worker remains.

The service supplies the bootstrap capabilities needed across Node/native
execution. Every SDK resident is independently checked for UID 2000,
`NoNewPrivs: 1`, and five empty capability sets.

Consumed intake refuses another launch. Failed setup, cancellation, owner loss,
partial finalization and lost results retain their state. This is preservation,
not general reconciliation, reboot recovery or a kernel-stall test.

## Validation and scope

`private-launcher.lab.ts` exercises the actual materializer, private admission,
release build and all three process stages, with no substituted launch callback:

- direct command success;
- post-birth setup failure;
- SDK cancellation and native-owner SIGKILL;
- finalizer and semantic-continuation cancellation;
- service success, main-owner SIGKILL and service stop;
- unchanged project/original input, zero-capability SDK residents, drained
  groups and consumed-attempt refusal.

The service tests use a freshly copied, fully verified, genuinely fs-verity
sealed **guest release**, then its canonical bundled entry. They install no
host service and fabricate no seal receipt.

Evidence is retained under
`~/.local/share/pi-kernel-lab/experiments/private-connect-20260915/`, including
failed revisions. Earlier continuation and interruption evidence remains
separate.

All results remain `productionAdmission: false`. The demonstrated workflow is
a scripted single-read-agent workflow. The authored answer is returned by the
command and appears in the service journal; the original public run database
remains queued and unchanged. That historical evidence did not establish
public result projection. The later [private result tests](PRIVATE-RESULT.md)
connect the same command/service lifecycle to the ordinary caller through a
separate root-owned presentation record, without changing either database.
Live-provider validation,
configured verification, acceptance, publication, settlement and retirement
are not established by these tests. No finding is closed by this connection.
