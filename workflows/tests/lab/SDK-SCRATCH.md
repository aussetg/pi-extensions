# SDK output scratch

The live read-only audit `flow_351fa07008f31cc07fb4117b9627c4bc`
made 23 successful provider requests and completed three SDK agents. The fourth
crashed when Bash output exceeded its display limit. Pi's output accumulator
opened `/tmp/pi-bash-….log`, but the worker has no `/tmp`. The asynchronous
WriteStream error killed Node; scope cleanup then hid it behind a generic error.

Native SDK profiles now set `TMPDIR=/state` before Node starts. This is the
existing root-issued, idmapped writable state directory in retained Btrfs
scratch. No mount, syscall, credential or project-write authority is added.
Enabled scratch quotas cover these files; disabled quotas remain disabled.

## Regression

Two SDK unit cases cross the 50 KiB and 2,000-line output limits. Each verifies
that the full file is complete, lies inside `TMPDIR`, and has mode `0600`.

Private lifecycle cases run the real SDK Bash tool. They produce 65,536 bytes,
reopen that log, produce 2,501 lines, reopen the second log, read the random
project specimen and finish. Both API-key and synthetic Codex OAuth transports
exercise this sequence. The seven-agent package audit also spills Bash output
in every agent.

- Old installed release `949a7d8a…` reproduces the exact unhandled
  `ENOENT … /tmp/pi-bash-….log` failure. Its failed run and process record remain.
- The actual privileged installer installed the exact host-built candidate
  `f3301087…` in the VM.
- Both typechecks, standalone Pi smoke, source audit, systemd integration and
  **830 tests across 97 files** passed.
- One installed-release suite passed **13 cases**: six native host cases and
  seven private lifecycles covering both spill transports, commands, package
  audit, writer settlement, scopes and a system service.
- Retained case data contains **11 spill logs**, all in private agent scratch,
  UID/GID 1000 and mode `0600`: two 65,536-byte logs, two 12,505-byte logs and
  seven 65,594-byte package-audit logs. The worker checks their presented owner
  against its own UID. Read-only project contents and public input databases
  remain unchanged.

Fresh CoW image copies used unlimited quota mode. The original image digest
stayed unchanged; no UID-2000 workers remained. Actual boundary installation
replaced 20 systemd-associated BPF program IDs, with all three link IDs unchanged.
The user manager and runtime directory were inactive, without lingering.

Evidence: `/lab/evidence/workflows-sdk-scratch-84e9fe70dcc3cf63`.
Tested source archive:
`sha256:84e9fe70dcc3cf632e4d46615bfe643320d862380c812049fc61b6eaea5751b3`.
Production source:
`sha256:0e7aaf8dd7c36d596203c0a544a2a2db88c8c5f6722c4a47e1a837e30f6e8890`.
Exact host candidate archive:
`sha256:0e104499903973856e7fe387f49398bb67ddb5eb46a0c73fb85c055e468c8467`.

All guest results are `productionAdmission: false`, with synthetic credentials
and localhost inference. The host audit was concluded through normal
reconciliation as failed; nothing was accepted or applied and its evidence
remains. Host installation, reload and a fresh live audit are still required.
