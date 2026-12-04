import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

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
  "workflow-physical-broker",
  "workflow-privileged-launcher",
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
  "src/agents/sdk-executor.ts",
  "src/agents/supervisor.ts",
  "src/agents/credential-snapshot.ts",
  "src/agents/entry-paths.ts",
  "src/agents/agent-worker-entry.js",
  "src/agents/agent-worker-release-entry.ts",
  "src/runtime/coordinator-release-entry.ts",
  "src/runtime/privileged-launcher-release-entry.ts",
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
  "src/agents/private-sdk-entry.ts",
  "src/agents/proposal-inventory-parser-entry.js",
  "src/runtime/coordinator-bootstrap.js",
  "src/runtime/private-finalizer-entry.ts",
  "native/workflow-coordinator-channel.c",
  "native/workflow-btrfs-delete-broker.c",
  "native/workflow-btrfs-send-client.c",
  "native/workflow-idmap-client.c",
  "native/workflow-idmap-mount.c",
  "native/workflow-proposal-collector.c",
  "native/workflow-proposal-inventory-runner.c",
  "native/workflow-proposal-publisher.c",
  "native/workflow-proposal-publisher-runner.c",
  "src/ui/workflow-proposal-read-model.ts",
  "src/proposals/run-context.ts",
  "src/proposals/settlement.ts",
  "src/proposals/settlement-state.ts",
  "src/proposals/live-apply.ts",
  "src/proposals/projection-policy.ts",
  "src/workspaces/auxiliary-roots.ts",
  "native/workflow-btrfs-send-broker.c",
  "native/workflow-private-send.c",
  "src/proposals/btrfs-send-delta.ts",
  "src/proposals/btrfs-send-request.ts",
  "src/proposals/btrfs-send-stream.ts",
  "src/proposals/inventory-policy.ts",
  "src/runtime/private-final-parser.ts",
  "src/runtime/private-final-send.ts",
  "src/runtime/private-final-proposal.ts",
  "src/runtime/private-final-inventory.ts",
  "src/runtime/private-final-verification.ts",
  "src/runtime/private-final-settlement.ts",
  "src/runtime/private-final-apply.ts",
  "src/runtime/run-deletion.ts",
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
  "delete-v1",
  "assertWorkflowRunDeletionSupported",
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
  "WorkflowProposalDatabase",
  "proposal.sqlite",
  "proposal-project.json",
  "pi-workflow-auxiliary-roots",
  "--checkpoint",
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

await assertShortPrivateFunctions(150);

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

const agentWorkerSource = await fs.readFile(
  path.join(root, "src", "agents", "sdk-worker.ts"),
  "utf8",
);
for (const file of await walk(path.join(root, "src", "agents"))) {
  const source = await fs.readFile(file, "utf8");
  for (const term of ["takeCredential", "refreshCredential", "credential-refresh", "createCredentialedRuntime"]) {
    if (source.includes(term)) {
      throw new Error(`Retired worker credential channel remains in ${path.relative(root, file)}`);
    }
  }
}
if (!agentWorkerSource.includes("inference: SdkWorkerInference;")
  || !agentWorkerSource.includes("protocol: AgentWorkerProtocol;")) {
  throw new Error("SDK execution must require private inference and tool authority");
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
    "WORKFLOW_RUN_DATABASE_FORMAT_VERSION = 19 as const",
  )
  || runSchemaSource.includes("proposal_database_metadata")
  || !runSchemaSource.includes("CHECK (format_version = ${WORKFLOW_RUN_DATABASE_FORMAT_VERSION})")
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
  // The sealed-bundle define exists only for the vendored Pi extension loader.
  // Runtime code must behave the same in source and in the sealed bundle.
  if (body.toString("utf8").includes("PI_WORKFLOW_SEALED")) {
    throw new Error(`Runtime source branches on the sealed bundle: ${path.relative(root, file)}`);
  }
  if (body.toString("utf8").includes("registerHooks")
    || body.toString("utf8").includes("--experimental-transform-types")) {
    throw new Error(`Runtime entry still contains source-resolution hooks: ${path.relative(root, file)}`);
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
  "dist/native/privileged-physical-api.json",
  "dist/native/workflow-btrfs-helper",
  "dist/native/workflow-btrfs-helper-client",
  "dist/native/workflow-btrfs-quota-client",
]) {
  const target = path.join(root, relative);
  const status = await fs.lstat(target).catch(error => {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  });
  if (!status?.isFile()) {
    throw new Error(`Required native build output is absent: ${relative}`);
  }
}

await assertNoUnreachableModules(release.bundledRuntime.entrypoints);

console.log("Workflow source audit passed");

/**
 * Every src module must be reachable from a live root, so abandoned
 * lifecycles cannot stay compiled, bundled and sealed. Roots are the extension,
 * the builtins and entry files named by the native launchers. Edges are
 * imports, plus entry files that live code names by path because it launches
 * them as separate processes. The release inventory lists files to verify, not
 * to launch, so its names are not edges.
 */
async function assertNoUnreachableModules(bundledEntrypoints) {
  const sourceRoot = path.join(root, "src");
  const inventory = path.join(sourceRoot, "runtime", "release-manifest.ts");
  const modules = (await walk(sourceRoot))
    .filter(file => /\.(?:ts|js)$/u.test(file) && !file.endsWith(".d.ts"));
  const known = new Set(modules);
  const byName = new Map();
  for (const file of modules) {
    const name = path.basename(file).replace(/\.ts$/u, ".js");
    byName.set(name, [...byName.get(name) ?? [], file]);
  }
  const launched = text => [...text.matchAll(/["'`/]([a-z0-9-]+-(?:entry|worker))\.js["'`]/gu)]
    .map(match => `${match[1]}.js`);
  const edges = new Map();
  for (const file of modules) {
    const text = await fs.readFile(file, "utf8");
    const targets = [];
    for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
      if (!fileName.startsWith(".")) continue;
      const base = path.resolve(path.dirname(file), fileName);
      const target = [base.replace(/\.js$/u, ".ts"), base].find(candidate => known.has(candidate));
      if (target) targets.push(target);
    }
    if (file !== inventory) {
      for (const name of launched(text)) {
        targets.push(...(byName.get(name) ?? []).filter(target => target !== file));
      }
    }
    edges.set(file, targets);
  }
  const reached = new Set();
  const pending = [
    path.join(sourceRoot, "extension.ts"),
    // index.ts loads the history renderers before the runtime.
    path.join(sourceRoot, "ui/history-renderers.ts"),
    ...modules.filter(file => file.endsWith(".flow.ts")),
  ];
  for (const file of (await walk(path.join(root, "native"))).filter(name => name.endsWith(".c"))) {
    for (const name of launched(await fs.readFile(file, "utf8"))) pending.push(...byName.get(name) ?? []);
  }
  while (pending.length) {
    const file = pending.pop();
    if (reached.has(file)) continue;
    reached.add(file);
    pending.push(...edges.get(file) ?? []);
  }
  const unreachable = modules.filter(file => !reached.has(file));
  if (unreachable.length) {
    throw new Error(`Unreachable source modules: ${
      unreachable.map(file => path.relative(root, file)).join(", ")
    }`);
  }
  for (const entry of bundledEntrypoints) {
    if (entry === "src/agents/image-resize-worker.js") continue; // Pi SDK asset
    const source = [entry.replace(/\.js$/u, ".ts"), entry]
      .map(relative => path.join(root, relative))
      .find(candidate => known.has(candidate));
    if (!source || !reached.has(source)) {
      throw new Error(`Bundled entry point has no live launcher: ${entry}`);
    }
  }
}

/** The private runtime stays readable: no function body, closures included,
 * spans more than `limit` lines. */
async function assertShortPrivateFunctions(limit) {
  const directory = path.join(root, "src", "runtime");
  const long = [];
  for (const name of (await fs.readdir(directory)).filter(name => /^private-.*\.ts$/u.test(name)).sort()) {
    const file = path.join(directory, name);
    const source = ts.createSourceFile(file, await fs.readFile(file, "utf8"), ts.ScriptTarget.Latest, true);
    const visit = node => {
      if (ts.isFunctionLike(node) && node.body) {
        const first = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
        const last = source.getLineAndCharacterOfPosition(node.end).line;
        if (last - first + 1 > limit) long.push(`src/runtime/${name}:${first + 1} (${last - first + 1} lines)`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  if (long.length) throw new Error(`Private runtime functions exceed ${limit} lines:\n  ${long.join("\n  ")}`);
}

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
