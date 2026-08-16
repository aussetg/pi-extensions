import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const release = JSON.parse(await fs.readFile(
  path.join(root, "dist", "release.json"),
  "utf8",
));
const packageManifest = JSON.parse(await fs.readFile(
  path.join(root, "package.json"),
  "utf8",
));
if (
  release.productionAdmission !== false
  || release.agentResourcePolicy?.loaderMode
    !== "virtual-modules-no-native"
  || !/^sha256:[a-f0-9]{64}$/u.test(
    release.agentResourcePolicy?.virtualModulesHash ?? "",
  )
) {
  throw new Error("Release lacks its closed agent resource policy");
}
if (!Array.isArray(release.files)) {
  throw new Error("Release manifest lacks its exact file inventory");
}
const releasePaths = [
  ...release.files.map(entry => entry?.path),
  ...release.bundledRuntime.entrypoints,
  ...release.bundledRuntime.assets,
];
for (const candidate of releasePaths) {
  if (
    typeof candidate !== "string"
    || candidate.split("/").includes("node_modules")
  ) {
    throw new Error("Release contains an invalid or packaged node_modules path");
  }
  if (/(?:^|[/_.-])(?:writer|receiver|curation)(?:$|[/_.-])/u.test(candidate)) {
    throw new Error(`Release contains retired architecture path ${candidate}`);
  }
}
const releaseText = JSON.stringify(release);
for (const term of [
  "workflow-writer",
  "proposal-writer",
  "writer-supervisor",
  "proposal-curation",
  "\"role\":\"writer\"",
]) {
  if (releaseText.includes(term)) {
    throw new Error(`Release contains retired architecture term ${term}`);
  }
}
for (const name of [
  "workflow-btrfs-helper-worker",
  "workflow-btrfs-quota-client",
  "workflow-btrfs-send-broker-worker",
  "workflow-idmap-mount-worker",
  "workflow-physical-broker",
  "workflow-privileged-launcher",
  "workflow-proposal-inventory-runner-worker",
  "workflow-proposal-publisher-runner-worker",
  "workflow-systemd-manager-worker",
]) {
  if (!release.files.some(entry => entry.path === `native/${name}`)) {
    throw new Error(`Release omits installed launcher file ${name}`);
  }
}
await assertPackageScripts(packageManifest);
const generatedRuntimeArtifacts = new Set([
  ...release.bundledRuntime.entrypoints,
  ...release.bundledRuntime.assets,
].map(relative => path.resolve(root, "dist", relative)));

const retiredPaths = [
  "native/workflow-btrfs-observer.bpf.c",
  "native/workflow-btrfs-observer-broker.c",
  "native/workflow-btrfs-observer-client.c",
  "native/workflow-btrfs-observer-shared.h",
  "scripts/btrfs-observer-probe.mjs",
  "scripts/btrfs-checkpoint-lab.mjs",
  "src/experiments/btrfs-observer.ts",
  "src/experiments/btrfs-observer-coverage.ts",
  "src/experiments/btrfs-observer-one-shot-plan.ts",
  "src/experiments/btrfs-checkpoint-policy.ts",
  "src/experiments/btrfs-checkpoint-lab.ts",
  "src/experiments/btrfs-one-shot-privilege-plan.ts",
  "src/workspaces/bubblewrap-project-view.ts",
  "src/candidates",
  "src/measurements/metrics.ts",
  "src/ui/workflow-approval-dialog.ts",
  "src/workspaces/mutations.ts",
  "native/workflow-writer-launcher.c",
  "scripts/run-conformance-tests.mjs",
  "src/agents/proposal-curation-tools.ts",
  "src/agents/writer-supervisor-entry.js",
  "src/artifacts/agent-inputs.ts",
  "src/artifacts/manifest.ts",
  "src/proposals/curation-contract.ts",
  "src/proposals/curation.ts",
  "src/systemd/proposal-writer-lifecycle.ts",
  "src/systemd/proposal-writer-native.ts",
  "src/systemd/proposal-writer.ts",
  "tests/conformance",
];

for (const relative of retiredPaths) {
  try {
    await fs.lstat(path.join(root, relative));
  } catch (error) {
    if (error?.code === "ENOENT") continue;
    throw error;
  }
  throw new Error(`Retired source path is present: ${relative}`);
}

const retiredSourceRoots = ["src", "native", "scripts", "systemd", "dist"];
const chronologyRoots = [...retiredSourceRoots, "tests"];
const retiredTerms = [
  "workflow-btrfs-observer",
  "btrfs-observer",
  "compileBpfProgram",
  "bubblewrap-project-view",
  "/usr/bin/bwrap",
  "bwrapPath",
  "privileged-brokers.json",
  "@ts-nocheck",
  "bootstrapVersion",
  "pi-workflow-btrfs-physical-authority-v1",
  "pi-workflow-btrfs-inspection-v1",
  "pi-workflow-btrfs-send-stream-evidence-v1",
  "pi-workflow-btrfs-send-parser-receipt-v1",
  "pi-workflow-btrfs-send-parser-v1",
  "metric-call",
  "sync-call",
  "candidate_workspaces",
  "workspace_epochs",
  "workspace_mutations",
  "workspace_checkpoint_path_states",
  "workspace_path_states",
  "candidate_workspace_lanes",
  "candidate_workspace_paths",
  "candidate_measurements",
  "candidate_verifications",
  "candidate_dispositions",
  "candidate_applies",
  "metric_sets",
  "workflow_measurements",
  "workflow_experiments",
  "scope_calls",
  "effect_settlements",
  "settlement_result_json",
  "settlement_failure_json",
  "run-waiting-apply",
  "approvalId",
  "workspace replay is retired",
  "workflow-writer-launcher",
  "pi-workflow-writer",
  "proposal-writer",
  "writer-supervisor",
  "proposal-curation",
  "initialReceiverPromptBytesMaximum",
  "receiverSemanticCallsMaximum",
  "processRolesAbsentBeforeCuration",
  "ProposalCodingProducerRuntime",
  "prepareProducer",
  "producerRuntime",
  "WRITER_UID",
  "WRITER_GID",
  "Producer summary:",
  "runtime curates",
];
for (const term of [
  "credentialMode",
  "readOnlyCredentialSnapshot",
  "operationalProviderEnvironment",
  "extensionsOverride(result)",
]) {
  for (const file of await walk(path.join(root, "src", "agents"))) {
    const source = await fs.readFile(file, "utf8");
    if (source.includes(term)) {
      throw new Error(
        `Retired ambient worker resource term ${term} remains in ${
          path.relative(root, file)
        }`,
      );
    }
  }
}

const coordinatorSource = await fs.readFile(
  path.join(root, "src", "runtime", "coordinator-service.ts"),
  "utf8",
);
for (const marker of [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "AZURE_OPENAI_API_KEY",
]) {
  if (coordinatorSource.includes(marker)) {
    throw new Error(
      `Coordinator still propagates broad provider credential ${marker}`,
    );
  }
}

const agentExecutorSource = await fs.readFile(
  path.join(root, "src", "agents", "sdk-executor.ts"),
  "utf8",
);
for (const pathMarker of [
  "/usr/lib/node_modules",
  "/opt/pi-coding-agent",
  "/usr/lib/pi-workflows/releases",
]) {
  if (!agentExecutorSource.includes(pathMarker)) {
    throw new Error(
      `Agent isolation does not mask mutable package path ${pathMarker}`,
    );
  }
}

const runSchemaSource = await fs.readFile(
  path.join(root, "src", "persistence", "run-database-schema.ts"),
  "utf8",
);
const worklistContractSource = await fs.readFile(
  path.join(root, "src", "runtime", "worklist-contract.ts"),
  "utf8",
);
if (
  !runSchemaSource.includes(
    "WORKFLOW_RUN_DATABASE_FORMAT_VERSION = 12 as const",
  )
  || !runSchemaSource.includes(
    "WORKFLOW_PROPOSAL_DATABASE_FORMAT_VERSION = 7 as const",
  )
  || !runSchemaSource.includes("CHECK (format_version = 12)")
  || !runSchemaSource.includes("CHECK (format_version = 7)")
  || !runSchemaSource.includes("CREATE TABLE worklist_groups (")
  || !runSchemaSource.includes("CREATE TABLE worklist_items (")
  || !runSchemaSource.includes("worklist_items_worklist_status")
  || !worklistContractSource.includes("WORKFLOW_WORKLIST_LIMITS")
  || !worklistContractSource.includes("workflowWorklistId")
) {
  throw new Error(
    "Workflow database formats and worklist contracts are not consistent",
  );
}

const implementationWord = "implementation";
const phaseWord = "phase";
const chronologyTerms = [
  {
    label: "numbered implementation milestone",
    pattern: /(?:^|[^A-Za-z0-9_])M(?:1[01]|[0-9])(?:[^A-Za-z0-9_]|$)/iu,
  },
  {
    label: "phased implementation wording",
    pattern: new RegExp(`\\b${implementationWord} ${phaseWord}s?\\b`, "iu"),
  },
  {
    label: "planned implementation wording",
    pattern: new RegExp(`\\b${implementationWord} plan\\b`, "iu"),
  },
  {
    label: "chronological implementation wording",
    pattern: new RegExp(`\\b(?:next open|later) ${phaseWord}s?\\b`, "iu"),
  },
  {
    label: "historical validation wording",
    pattern: new RegExp(
      `\\b(?:${[
        "pre-" + "cutover",
        "runtime " + "cutover",
        "guest " + "experiment",
        "guest " + "series",
      ].join("|")})\\b`,
      "iu",
    ),
  },
];

const maintainedFiles = [
  ...await Promise.all(chronologyRoots.map(relative => walk(path.join(root, relative)))),
  ["README.md", "SECURITY.md", "package.json"].map(relative => path.join(root, relative)),
].flat();

for (const file of await walk(path.join(root, "src"))) {
  const body = await fs.readFile(file);
  if (body.includes(0)) continue;
  if (body.toString("utf8").includes("process.execPath")) {
    throw new Error(
      `Standalone runtime source may not execute Pi as Node: ${path.relative(root, file)}`,
    );
  }
}

for (const relative of retiredSourceRoots) {
  const directory = path.join(root, relative);
  const files = await walk(directory);
  for (const file of files) {
    if (
      path.resolve(file) === path.resolve(fileURLToPath(import.meta.url))
      || generatedRuntimeArtifacts.has(path.resolve(file))
    ) {
      continue;
    }
    const source = await fs.readFile(file, "utf8");
    for (const term of retiredTerms) {
      if (source.includes(term)) {
        throw new Error(
          `Retired source term ${term} remains in ${path.relative(root, file)}`,
        );
      }
    }
  }
}

for (const file of maintainedFiles) {
  const relative = path.relative(root, file);
  if (generatedRuntimeArtifacts.has(path.resolve(file))) continue;
  for (const term of chronologyTerms) {
    if (term.pattern.test(relative)) {
      throw new Error(`${term.label} remains in path ${relative}`);
    }
  }
  const body = await fs.readFile(file);
  if (body.includes(0)) continue;
  const source = body.toString("utf8");
  for (const term of chronologyTerms) {
    if (term.pattern.test(source)) {
      throw new Error(`${term.label} remains in ${relative}`);
    }
  }
}

for (const relative of [
  "dist/native/btrfs-helper.json",
  "dist/native/proposal-inventory.json",
  "dist/native/proposal-projection.json",
  "dist/native/workflow-btrfs-helper",
  "dist/native/workflow-btrfs-quota-client",
  "dist/native/workflow-idmap-mount",
  "dist/native/workflow-proposal-collector",
  "dist/native/workflow-proposal-inventory-runner",
  "dist/native/workflow-proposal-publisher",
  "dist/native/workflow-proposal-publisher-runner",
]) {
  const target = path.join(root, relative);
  const status = await fs.lstat(target).catch(error => {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  });
  if (!status?.isFile()) {
    throw new Error(`Required proposal-native build output is absent: ${relative}`);
  }
}

console.log("Workflow source audit passed");

async function assertPackageScripts(manifest) {
  const scripts = manifest?.scripts;
  if (!scripts || typeof scripts !== "object" || Array.isArray(scripts)) {
    throw new Error("Package manifest lacks scripts");
  }
  for (const name of [
    "build",
    "typecheck",
    "typecheck:flows",
    "test",
    "test:unit",
    "test:production",
    "test:source-audit",
    "test:schedule-systemd",
    "test:disposable-host-quota",
    "check",
  ]) {
    if (typeof scripts[name] !== "string" || scripts[name].trim() === "") {
      throw new Error(`Required package script is absent: ${name}`);
    }
  }
  for (const name of [
    "test:commands",
    "test:conformance",
    "test:coordinator",
    "test:semantic-engine",
    "test:systemd",
  ]) {
    if (Object.hasOwn(scripts, name)) {
      throw new Error(`Retired package script remains: ${name}`);
    }
  }
  if (scripts["test:unit"].includes("--passWithNoTests")) {
    throw new Error("Unit tests still permit an empty suite");
  }
  if (!scripts.check.includes("npm run test:source-audit")) {
    throw new Error("Main check omits the source audit");
  }
  for (const [name, command] of Object.entries(scripts)) {
    for (const match of command.matchAll(/\bnpm run ([A-Za-z0-9:_-]+)/gu)) {
      if (!Object.hasOwn(scripts, match[1])) {
        throw new Error(
          `Package script ${name} references absent script ${match[1]}`,
        );
      }
    }
    for (const match of command.matchAll(/\bnode (scripts\/[A-Za-z0-9_.-]+\.mjs)\b/gu)) {
      const status = await fs.lstat(path.join(root, match[1])).catch(error => {
        if (error?.code === "ENOENT") return undefined;
        throw error;
      });
      if (!status?.isFile()) {
        throw new Error(
          `Package script ${name} references absent file ${match[1]}`,
        );
      }
    }
  }
  const readme = await fs.readFile(path.join(root, "README.md"), "utf8");
  for (const match of readme.matchAll(/\bnpm run ([A-Za-z0-9:_-]+)/gu)) {
    if (!Object.hasOwn(scripts, match[1])) {
      throw new Error(
        `README references absent package script ${match[1]}`,
      );
    }
  }
}

async function walk(directory) {
  const result = [];
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return result;
    throw error;
  }
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await walk(file));
    else if (entry.isFile()) result.push(file);
  }
  return result;
}
