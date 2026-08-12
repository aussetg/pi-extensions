import fs from "node:fs";
import path from "node:path";
import {
  sameCommandExecutorProtocol,
  type HostCommandExecutor,
  type HostCommandResult,
} from "../commands/executor.js";
import {
  WORKFLOW_STORAGE_GID,
  WORKFLOW_STORAGE_UID,
} from "../workspaces/btrfs-project-storage.js";
import { DEFINITION_LIMITS } from "../definition/limits.js";
import type { SafetyConfiguration } from "../runtime/durable-types.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  verificationCommandProfile,
} from "../verification/environment.js";
import type {
  VerificationCommandProfile,
  VerificationProfileSnapshot,
} from "../verification/profiles.js";
import {
  PROPOSAL_VERIFICATION_LIMITS,
} from "./verification-policy.js";
import {
  normalizeProposalVerificationProfile,
  proposalVerificationExecutorHash,
  type ProposalCleanVerificationExecutor,
  type ProposalVerificationCheckExecution,
  type ProposalVerificationExecution,
  type ProposalVerificationPlan,
} from "./verification.js";

/**
 * Verification adapter over the one existing contained command path. Every check gets a
 * new disposable project copy rooted only in immutable F. The command
 * executor collects the complete service before this adapter reports success.
 */
export class WorkflowProposalCommandVerifier
implements ProposalCleanVerificationExecutor {
  constructor(
    readonly runDirectory: string,
    readonly command: HostCommandExecutor,
    readonly safety: SafetyConfiguration,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.runDirectory = path.resolve(runDirectory);
  }

  describe() {
    return this.command.describe();
  }

  async verify(input: {
    plan: ProposalVerificationPlan;
    profile: VerificationProfileSnapshot;
    final: {
      objectId: string;
      path: string;
      cwd: string;
      receiptHash: string;
      readOnly: true;
    };
    evidenceDirectory: string;
    signal?: AbortSignal;
  }): Promise<ProposalVerificationExecution> {
    input.signal?.throwIfAborted();
    const profile = normalizeProposalVerificationProfile(input.profile);
    const descriptor = this.describe();
    if (
      input.plan.executorHash
        !== proposalVerificationExecutorHash(descriptor)
      || input.plan.sourceProfileHash !== profile.hash
      || input.final.objectId !== input.plan.finalObjectId
      || input.final.receiptHash !== input.plan.finalObjectReceiptHash
      || input.final.readOnly !== true
    ) {
      throw new Error("Proposal verifier input changed exact authority");
    }
    await Promise.all([
      assertPrivateDirectory(this.runDirectory, "verification run directory"),
      assertPrivateDirectory(
        input.evidenceDirectory,
        "verification evidence directory",
      ),
      assertExactFinalDirectory(input.final.path),
      assertExactFinalDirectory(input.final.cwd),
    ]);
    const startedAt = this.timestamp();
    const checks: ProposalVerificationCheckExecution[] = [];
    for (let index = 0; index < input.plan.checks.length; index++) {
      input.signal?.throwIfAborted();
      const planned = input.plan.checks[index]!;
      const checkStartedAt = this.timestamp();
      const command = commandFor(profile, planned.gate, planned.commandId);
      let result: HostCommandResult | undefined;
      if (command) {
        const commandProfile = verificationCommandProfile(
          profile.id,
          planned.gate,
          command,
          "temporary",
        );
        result = await this.command.execute({
          runId:
            `flow_${input.plan.transitionId.slice("transition_".length)}`,
          operationPath:
            `proposal/${input.plan.selectionId}/verify:${planned.name}`,
          attempt: 1,
          executionId: verificationExecutionId(
            input.plan,
            planned.name,
          ),
          runDir: this.runDirectory,
          workspaceRoot: path.resolve(input.final.path),
          cwd: path.resolve(input.final.cwd),
          profile: commandProfile,
          arguments: {},
          effect: "temporary",
          safety: this.safety,
          maximumOutputBytes: Math.min(
            commandProfile.outputLimitBytes,
            this.safety.outputBytes,
            DEFINITION_LIMITS.commandStreamBytes,
          ),
          inlineLimitBytes: Math.min(
            commandProfile.outputLimitBytes,
            this.safety.outputBytes,
            DEFINITION_LIMITS.commandInlineBytes,
          ),
          unitKind: "verification",
        }, input.signal ?? new AbortController().signal);
        if (
          !sameCommandExecutorProtocol(descriptor, result.executor)
          || result.invocation.profileId !== commandProfile.id
          || result.invocation.profileHash !== commandProfile.hash
          || result.invocation.effect !== "temporary"
          || !result.unitCleaned
        ) {
          throw new Error(
            "Proposal verification service was not exactly collected",
          );
        }
      } else if (planned.notApplicable === null) {
        throw new Error("Proposal verification plan lost its command");
      }
      const completedAt = this.timestamp();
      const evidence = {
        format: "pi-workflow-proposal-verification-check-evidence" as const,
        formatVersion: 1 as const,
        verificationAttemptId: input.plan.verificationAttemptId,
        transitionId: input.plan.transitionId,
        selectionId: input.plan.selectionId,
        finalObjectId: input.plan.finalObjectId,
        finalObjectReceiptHash: input.plan.finalObjectReceiptHash,
        profileBindingHash: input.plan.profileBindingHash,
        checkPlanHash: planned.checkPlanHash,
        name: planned.name,
        cleanSource: "fresh-f-derivative" as const,
        proposalExposed: false as const,
        verificationWritesDiscarded: true as const,
        ...(result
          ? {
              command: {
                profileId: result.invocation.profileId,
                profileHash: result.invocation.profileHash,
                invocationHash: result.invocation.hash,
                status: result.status,
                exitCode: result.exitCode,
                exitEvidence: result.exitEvidence,
                stdout: {
                  ...result.stdoutEvidence,
                  inlineBase64: result.stdout.toString("base64"),
                },
                stderr: {
                  ...result.stderrEvidence,
                  inlineBase64: result.stderr.toString("base64"),
                },
                unit: result.unit,
                cgroup: result.cgroup ?? null,
                unitCleaned: result.unitCleaned,
                startedAt: result.startedAt,
                endedAt: result.endedAt,
              },
            }
          : {
              notApplicable: planned.notApplicable!,
            }),
        startedAt: checkStartedAt,
        completedAt,
        productionAdmission: false as const,
      };
      const evidenceBytes = Buffer.from(`${stableJson(evidence)}\n`, "utf8");
      if (
        evidenceBytes.length
          > PROPOSAL_VERIFICATION_LIMITS.maximumCheckEvidenceBytes
      ) {
        throw new Error("Proposal verification check evidence is too large");
      }
      const evidencePath = path.join(
        input.evidenceDirectory,
        `check-${String(index).padStart(3, "0")}.json`,
      );
      await writeExactFile(evidencePath, evidenceBytes);
      const checkBody = {
        name: planned.name,
        outcome: result ? commandOutcome(result) : "passed" as const,
        exitCode: result?.exitCode ?? null,
        evidenceArtifactHash: sha256(evidenceBytes),
        unit: result?.unit ?? null,
        startedAt: checkStartedAt,
        completedAt,
      };
      checks.push({
        ...checkBody,
        executionHash: stableHash({
          format:
            "pi-workflow-proposal-verification-check-execution-hash",
          value: checkBody,
        }),
      });
    }
    const completedAt = this.timestamp();
    return {
      verificationAttemptId: input.plan.verificationAttemptId,
      transitionId: input.plan.transitionId,
      selectionId: input.plan.selectionId,
      finalObjectId: input.plan.finalObjectId,
      finalObjectReceiptHash: input.plan.finalObjectReceiptHash,
      profileBindingHash: input.plan.profileBindingHash,
      executorHash: input.plan.executorHash,
      cleanSource: "fresh-f-derivative",
      proposalExposed: false,
      verificationWritesDiscarded: true,
      checks,
      units: [...new Set(
        checks.flatMap(check => check.unit ? [check.unit] : []),
      )].sort(),
      verifierAbsent: true,
      startedAt,
      completedAt,
    };
  }

  private timestamp(): string {
    return this.now().toISOString();
  }
}

function commandFor(
  profile: VerificationProfileSnapshot,
  gate: "tests" | "diagnostics",
  commandId: string | null,
): VerificationCommandProfile | undefined {
  const configured = profile[gate];
  if (commandId === null) {
    if (Array.isArray(configured)) {
      throw new Error(`Proposal verification ${gate} unexpectedly has commands`);
    }
    return undefined;
  }
  if (!Array.isArray(configured)) {
    throw new Error(`Proposal verification ${gate} lost its commands`);
  }
  const command = configured.find(entry => entry.id === commandId);
  if (!command) {
    throw new Error(
      `Proposal verification ${gate} lost command ${commandId}`,
    );
  }
  return command;
}

function commandOutcome(
  result: HostCommandResult,
): "passed" | "failed" | "error" {
  if (result.status === "completed") {
    return result.exitCode === 0 ? "passed" : "failed";
  }
  return "error";
}

function verificationExecutionId(
  plan: ProposalVerificationPlan,
  checkName: string,
): string {
  return `verification_${stableHash({
    format: "pi-workflow-proposal-verification-execution",
    verificationAttemptId: plan.verificationAttemptId,
    checkName,
  }).slice(7, 39)}`;
}

async function assertPrivateDirectory(
  directoryInput: string,
  label: string,
): Promise<void> {
  const directory = path.resolve(directoryInput);
  const [status, real] = await Promise.all([
    fs.promises.lstat(directory),
    fs.promises.realpath(directory),
  ]);
  const processUid = process.getuid?.() ?? status.uid;
  const processGid = process.getgid?.() ?? status.gid;
  const ownedByCoordinator =
    status.uid === processUid && status.gid === processGid;
  const rootUsingStorageAuthority =
    processUid === 0
    && processGid === 0
    && status.uid === WORKFLOW_STORAGE_UID
    && status.gid === WORKFLOW_STORAGE_GID;
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || real !== directory
    || (!ownedByCoordinator && !rootUsingStorageAuthority)
    || (status.mode & 0o777) !== 0o700
  ) {
    throw new Error(`${label} is not private`);
  }
}

async function assertExactFinalDirectory(directoryInput: string): Promise<void> {
  const directory = path.resolve(directoryInput);
  const [status, real] = await Promise.all([
    fs.promises.lstat(directory),
    fs.promises.realpath(directory),
  ]);
  if (!status.isDirectory() || status.isSymbolicLink() || real !== directory) {
    throw new Error("Proposal verification F path is unsafe");
  }
}

async function writeExactFile(target: string, bytes: Buffer): Promise<void> {
  const handle = await fs.promises.open(
    target,
    fs.constants.O_WRONLY
      | fs.constants.O_CREAT
      | fs.constants.O_EXCL
      | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.chmod(0o400);
  } finally {
    await handle.close();
  }
  const parent = await fs.promises.open(path.dirname(target), "r");
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}
