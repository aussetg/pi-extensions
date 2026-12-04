# Sealed host OAuth

Pi 1.3.0 deliberately hides its default OAuth imports from bundlers. A sealed
host entry therefore needs the public `registerBunOAuthFlows` registry. Despite
its name, this registry also works in Node: it supplies static SDK modules,
not a Bun runtime dependency. Registration stays in the credential-holding
host entry, after its privilege and admission checks. Workers receive neither
credentials nor refresh authority.

The build requires the registry and concrete Codex/Anthropic OAuth modules in
the host bundle's dependency evidence. Checking external imports alone misses
the SDK's variable-specifier OAuth imports.

## Regression

`host-inference.lab.ts` selects the installed release through
`PI_PRIVATE_RELEASE`. Its `oauth-codex` case uses an unsigned synthetic token
and a localhost Codex Responses fixture. The fixture checks the account header,
decodes bounded zstd requests, and returns SDK-parsed SSE tool calls.
`private-launcher.lab.ts` additionally completes a read-only OAuth agent,
including actual SDK reads, its finish receipt, capture and ordinary-user result
reading. Project contents and the public input database remain unchanged.

With the same corrected fixture:

- Installed old release `b5805032…` fails the native OAuth case.
- Installed candidate `949a7d8a…` passes it.
- A fresh private OAuth run, `flow_884c3cc90b5a58dce0c845631f669057`,
  completes and passes its lifecycle assertions.

The candidate was installed by the actual privileged installer using the exact
host-built bytes. Its production source hash is
`sha256:4865e4d79ff51707e551c304e86008e4658cd5210bf7914bae9033a3a5b20bc1`.

## Verification and retained evidence

- Both typechecks, standalone Pi smoke, source audit, systemd integration,
  and **828 tests across 96 files** passed.
- **11 distinct installed-release cases passed across qualified runs:** six
  native host cases, plus OAuth read-only execution, package audit, writer
  settlement, scoped execution and system-service execution.
- Earlier failures remain separate: an extra fixture role, an inaccessible
  private build path, an intermediate staging tree with private directories,
  offline/candidate-custody preflight refusals, missing fixture zstd decoding,
  and an incorrect single-agent capture-count assertion. The last of these
  occurred after semantic completion; it was still retained as a failed test.
- All workspace epochs used fresh CoW image copies with quotas disabled.
  The original image digest stayed unchanged. No UID-2000 workers remained.
- Actual boundary installation replaced 20 systemd-associated BPF program IDs;
  all three existing BPF link IDs were unchanged.

Evidence: `/lab/evidence/workflows-oauth-2858fc2d1f8ff333`.
The final fixture source archive is
`sha256:3b91240560cc0d466506cc0250c97f9237279e3e1df59ccb2c856d2d034933d3`.
The tested host candidate archive is
`sha256:04dae6ba64017f1b94e53e31364ccbe7c4901a0bf792537311561f1c145d5b5d`.

These are guest results with `productionAdmission: false` and synthetic
credentials. A separate bounded host diagnostic authenticated successfully
against the real provider, without project data. The live workflow audit still
requires host installation/reload and a fresh run.
