#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const command = args.shift();
const options = parseOptions(args);

if (command === "materialize") {
  process.stdout.write(`${JSON.stringify(await materialize(options))}\n`);
} else if (command === "mutate") {
  process.stdout.write(`${JSON.stringify(await mutate(options))}\n`);
} else if (command === "source-snapshot") {
  process.stdout.write(`${JSON.stringify(await sourceSnapshot(options))}\n`);
} else if (command === "terminal-cleanup") {
  process.stdout.write(`${JSON.stringify(await terminalCleanup(options))}\n`);
} else {
  throw new Error(
    "Expected materialize, source-snapshot, mutate, or terminal-cleanup",
  );
}

async function materialize(input) {
  if ((process.geteuid?.() ?? -1) !== 1000) {
    throw new Error("Guest materialization must run as storage UID 1000");
  }
  const agentDir = exactAbsolute(input.get("--agent-dir"), "agent directory");
  const project = exactAbsolute(input.get("--project"), "project");
  const kind = input.get("--kind");
  if (kind !== "paused" && kind !== "mutation") {
    throw new Error("Guest materialization kind must be paused or mutation");
  }
  const hasFiles = input.has("--files");
  const auxiliary = input.get("--auxiliary");
  const fileCount = hasFiles
    ? Number(input.get("--files"))
    : 0;
  if (
    input.size !== 3 + (hasFiles ? 1 : 0) + (auxiliary ? 1 : 0)
    || !Number.isSafeInteger(fileCount)
    || fileCount < 0
    || fileCount > 10_000
  ) {
    throw new Error("Unexpected materialization option");
  }
  const runtime = path.resolve("dist");
  const [
    { sdkAgentWorkerDescriptor },
    { sandboxedCommandExecutorDescriptor },
    { HostMeasurementEnvironmentProvider },
    { WorkflowRunCatalog },
    { WorkflowRunDatabase },
    { WorkflowRegistry },
    { prepareWorkflowLaunchTemplate },
    { createWorkflowAuxiliaryRootsDeclaration },
    { stableJson },
    {
      DEFAULT_WORKFLOW_SAFETY_CONFIGURATION,
      materializeWorkflowRun,
    },
  ] = await Promise.all([
    load(runtime, "src/agents/sdk-descriptor.js"),
    load(runtime, "src/commands/executor-descriptor.js"),
    load(runtime, "src/measurements/environment.js"),
    load(runtime, "src/persistence/run-catalog.js"),
    load(runtime, "src/persistence/run-database.js"),
    load(runtime, "src/registry/structured-workflows.js"),
    load(runtime, "src/runtime/workflow-launch-template.js"),
    load(runtime, "src/workspaces/auxiliary-roots.js"),
    load(runtime, "src/utils/stable-json.js"),
    load(runtime, "src/runtime/workflow-run-materializer.js"),
  ]);
  await fs.promises.mkdir(project, { recursive: false, mode: 0o700 });
  await Promise.all([
    fs.promises.writeFile(path.join(project, "value.txt"), "before\n"),
    fs.promises.writeFile(
      path.join(project, "package.json"),
      `${JSON.stringify({
        name: "pi-workflow-privileged-acceptance",
        private: true,
        scripts: {
          test: "test -f value.txt",
          typecheck: "true",
        },
      })}\n`,
    ),
  ]);
  if (auxiliary) {
    if (
      !/^[a-z][a-z0-9_-]{0,63}$/u.test(auxiliary)
      || auxiliary.startsWith(".pi-workflow-")
    ) {
      throw new Error("Guest auxiliary root path is invalid");
    }
    const auxiliaryRoot = path.join(project, auxiliary);
    await execute("/usr/bin/btrfs", [
      "subvolume",
      "create",
      auxiliaryRoot,
    ]);
    const declaration = createWorkflowAuxiliaryRootsDeclaration([
      auxiliary,
    ]);
    await Promise.all([
      fs.promises.writeFile(
        path.join(auxiliaryRoot, "value.txt"),
        "nested-before\n",
      ),
      fs.promises.writeFile(
        path.join(project, ".pi-workflow-auxiliary-roots.json"),
        `${stableJson(declaration)}\n`,
      ),
    ]);
  }
  if (fileCount) {
    const fixtureRoot = path.join(project, "fixture");
    await fs.promises.mkdir(fixtureRoot);
    await Promise.all(Array.from({ length: fileCount }, (_, index) =>
      fs.promises.writeFile(
        path.join(fixtureRoot, `file-${String(index).padStart(5, "0")}`),
        `${index}\n`,
      )));
  }
  const registry = new WorkflowRegistry();
  await registry.refresh(project, {
    builtinDir: path.join(runtime, "src", "builtins"),
    userDir: path.join(agentDir, "workflows"),
    includeProject: false,
  });
  const definition = registry.resolve("builtin:coding");
  const template = await prepareWorkflowLaunchTemplate({
    definition,
    input: { objective: "Replace value.txt with the exact text after." },
    authority: "user",
    cwd: project,
    projectTrusted: false,
    availableModels: ["test/model"],
    defaultModel: "test/model",
    thinking: "off",
    agentExecutor: sdkAgentWorkerDescriptor(),
    commandExecutor: sandboxedCommandExecutorDescriptor(),
    measurementEnvironment:
      new HostMeasurementEnvironmentProvider().describe(),
  });
  const catalog = new WorkflowRunCatalog(
    path.join(agentDir, "workflow-runs"),
  );
  const materializeStages = [];
  const materializeStarted = performance.now();
  const materialized = await materializeWorkflowRun({
    catalog,
    template,
    cwd: project,
    origin: {
      kind: "interactive",
      authority: "user",
      mode: "async",
      sessionId: `guest-${kind}`,
    },
    safety: {
      ...DEFAULT_WORKFLOW_SAFETY_CONFIGURATION,
      concurrency: 1,
      maximumAgentLaunches: 8,
      memoryBytes: 2 * 1024 * 1024 * 1024,
      tasks: 512,
      cpuQuotaPercent: 400,
      outputBytes: 64 * 1024 * 1024,
      commandTimeoutMs: 120_000,
    },
    proposalAgentDir: agentDir,
    onStage(stage) {
      materializeStages.push({
        stage,
        milliseconds: performance.now() - materializeStarted,
      });
    },
  });
  const materializeMilliseconds = performance.now() - materializeStarted;
  if (kind === "paused") {
    const database = WorkflowRunDatabase.open(materialized.paths.database);
    try {
      const queued = database.readRun();
      database.transitionRun(queued.revision, {
        status: "running",
        at: new Date().toISOString(),
      });
      const running = database.readRun();
      database.transitionRun(running.revision, {
        status: "paused",
        reason: {
          category: "user",
          code: "guest-acceptance-paused",
          summary: "Guest acceptance launch must not invoke a model.",
          retryable: true,
        },
        at: new Date().toISOString(),
      });
    } finally {
      database.close();
    }
  }
  return {
    format: "pi-workflow-privileged-guest-materialization",
    kind,
    runId: materialized.runId,
    runDirectory: materialized.paths.root,
    project,
    fileCount,
    auxiliary: auxiliary ?? null,
    materializeMilliseconds,
    materializeStages,
  };
}

async function mutate(input) {
  if (
    (process.geteuid?.() ?? -1) !== 1_000
    || (process.getegid?.() ?? -1) !== 1_000
  ) {
    throw new Error(
      "Guest physical acceptance requires semantic UID/GID 1000",
    );
  }
  const semanticCredentials = await assertAllCapabilitySetsEmpty();
  const release = exactAbsolute(input.get("--release"), "release");
  const runId = input.get("--run-id");
  const conflict = input.get("--conflict");
  if (
    !/^flow_[a-f0-9]{32}$/u.test(runId ?? "")
    || (conflict !== undefined && conflict !== "yes")
    || input.size !== 2 + (conflict ? 1 : 0)
  ) {
    throw new Error("Guest mutation requires one exact run id");
  }
  const [
    { WorkflowArtifactStore },
    { WorkflowRunDatabase },
    { normalizeWorkflowProposalRunContext },
    { openWorkflowAncestorProposalProject },
    { WorkflowProposalCodingLifecycle },
    { WorkflowProposalCodingPhysicalBoundary },
    {
      assertCurrentWorkflowPrivilegedRunBinding,
      workflowPrivilegedLaunchPolicyFromEnvironment,
    },
    { readWorkflowPrivilegedSourceSnapshot },
    { BtrfsNativeHelper },
  ] = await Promise.all([
    load(release, "src/artifacts/store.js"),
    load(release, "src/persistence/run-database.js"),
    load(release, "src/proposals/run-context.js"),
    load(release, "src/proposals/project-service.js"),
    load(release, "src/proposals/coding-lifecycle.js"),
    load(release, "src/proposals/coding-physical.js"),
    load(release, "src/runtime/privileged-run-binding.js"),
    load(release, "src/runtime/privileged-physical-broker.js"),
    load(release, "src/workspaces/btrfs-native.js"),
  ]);
  const policy = workflowPrivilegedLaunchPolicyFromEnvironment();
  const runDirectory = path.join(policy.runRoot, runId);
  const proposalContext = normalizeWorkflowProposalRunContext(JSON.parse(
    await fs.promises.readFile(
      path.join(runDirectory, "context", "proposal-project.json"),
      "utf8",
    ),
  ));
  const source = await readWorkflowPrivilegedSourceSnapshot(
    policy.bindingRoot,
    runId,
  );
  const project = await openWorkflowAncestorProposalProject({
    context: proposalContext,
    source,
    helper: new BtrfsNativeHelper({
      helperPath: path.join(
        release,
        "native",
        "workflow-btrfs-helper-client",
      ),
    }),
    signal: new AbortController().signal,
  });
  const database = WorkflowRunDatabase.open(
    path.join(runDirectory, "run.sqlite"),
  );
  let physical;
  let binding;
  try {
    const run = database.readRun();
    binding = await assertCurrentWorkflowPrivilegedRunBinding(
      runDirectory,
      run,
    );
    const resources = JSON.parse(await fs.promises.readFile(
      path.join(runDirectory, "context", "static-resources.json"),
      "utf8",
    ));
    physical = new WorkflowProposalCodingPhysicalBoundary({
      runDir: runDirectory,
      runDatabase: database,
      artifacts: new WorkflowArtifactStore(runDirectory, database),
      resources,
      safety: run.safety,
      project,
    });
    const lifecycle = new WorkflowProposalCodingLifecycle({
      runId,
      objective: "Replace value.txt with the exact text after.",
      project,
      physical,
    });
    const signal = new AbortController().signal;
    const producer = await lifecycle.prepareProducer(signal);
    const auxiliaryPath = source.auxiliaryRoots[0]?.semanticPath;
    const workspace = {
      mode: producer.workspace.mode,
      root: producer.workspace.root,
      cwd: producer.workspace.cwd,
      workspaceId: producer.workspace.workspace.workspaceId,
      objectId: producer.workspace.workspace.objectId,
      authorityHash: producer.workspace.workspace.authorityHash,
      mutationHead: producer.workspace.workspace.mutationHead,
    };
    await producer.writer.executeTool({
      workspace,
      executionId: "execution:guest-producer",
      attemptId: "attempt:guest-producer",
      toolCallId: "tool:guest-write",
      toolName: "write",
      payload: { path: "value.txt", content: "after\n" },
      signal,
    });
    if (auxiliaryPath) {
      await producer.writer.executeTool({
        workspace,
        executionId: "execution:guest-producer",
        attemptId: "attempt:guest-producer",
        toolCallId: "tool:guest-write-auxiliary",
        toolName: "write",
        payload: {
          path: `${auxiliaryPath}/value.txt`,
          content: "nested-after\n",
        },
        signal,
      });
    }
    const producerTools = await lifecycle.producerTools(signal);
    await requiredTool(producerTools, "producer_handoff").execute(
      "tool:guest-handoff",
      {
        summary: "Replaced the requested value.",
        details: "value.txt now contains the exact requested text.",
        intendedPaths: [
          { path: "value.txt", scope: "exact" },
          ...(auxiliaryPath
            ? [{
                path: `${auxiliaryPath}/value.txt`,
                scope: "exact",
              }]
            : []),
        ],
        artifactPaths: [],
        noisePaths: [],
        checks: [{
          label: "File written through dedicated writer",
          command: null,
          outcome: "passed",
        }],
        unresolvedQuestions: [],
      },
      signal,
    );
    await lifecycle.completeProducer(signal);
    const receiverTools = await lifecycle.receiverTools(signal);
    await requiredTool(receiverTools, "changes_promote").execute(
      "tool:guest-promote",
      {
        path: "value.txt",
        scope: "exact",
        reason: "This is the exact requested project mutation.",
      },
      signal,
    );
    if (auxiliaryPath) {
      await requiredTool(receiverTools, "changes_promote").execute(
        "tool:guest-promote-auxiliary",
        {
          path: `${auxiliaryPath}/value.txt`,
          scope: "exact",
          reason: "This is the exact requested auxiliary mutation.",
        },
        signal,
      );
    }
    await requiredTool(receiverTools, "changes_finalize").execute(
      "tool:guest-finalize",
      {},
      signal,
    );
    if (conflict) {
      await fs.promises.writeFile(
        path.join(proposalContext.hostProjectRoot, "value.txt"),
        "manual-before-apply\n",
      );
    }
    const acknowledgement = await requiredTool(
      receiverTools,
      "proposal_acknowledge",
    ).execute(
      "tool:guest-acknowledge",
      { summary: "Clean verification passed for the selected mutation." },
      signal,
    );
    const state = lifecycle.state();
    const liveValue = await fs.promises.readFile(
      path.join(proposalContext.hostProjectRoot, "value.txt"),
      "utf8",
    );
    const auxiliaryValue = auxiliaryPath
      ? await fs.promises.readFile(
          path.join(
            proposalContext.hostProjectRoot,
            auxiliaryPath,
            "value.txt",
          ),
          "utf8",
        )
      : null;
    if (
      state.status !== "accepted"
      || liveValue !== (conflict ? "manual-before-apply\n" : "after\n")
      || (
        auxiliaryPath
        && auxiliaryValue
          !== (conflict ? "nested-before\n" : "nested-after\n")
      )
      || acknowledgement.details?.response?.status
        !== (conflict ? "conflicted" : "applied")
    ) {
      throw new Error("Guest mutation did not settle and apply exact state");
    }
    let terminalRun = database.readRun();
    if (
      terminalRun.status === "queued"
      || terminalRun.status === "paused"
    ) {
      terminalRun = database.transitionRun(terminalRun.revision, {
        status: "running",
        at: new Date().toISOString(),
      });
    }
    const rootScope = database.readScope(terminalRun.rootScopeId);
    if (!rootScope) {
      throw new Error("Guest mutation lost its root workflow scope");
    }
    if (rootScope.status === "active") {
      database.completeScope({
        expectedRevision: terminalRun.revision,
        scopeId: rootScope.scopeId,
        status: "completed",
        terminalKey: rootScope.seedKey,
        at: new Date().toISOString(),
      });
      terminalRun = database.readRun();
    }
    if (terminalRun.status !== "completed") {
      database.transitionRun(terminalRun.revision, {
        status: "completed",
        rootTerminalKey: rootScope.seedKey,
        result: acknowledgement.details?.response ?? null,
        at: new Date().toISOString(),
      });
    }
    return {
      format: "pi-workflow-privileged-guest-mutation",
      productionAdmission: false,
      testAdmission: policy.admission,
      semanticCredentials,
      runId,
      releaseHash: policy.releaseHash,
      bindingHash: binding.bindingHash,
      transitionId: state.reservation.transitionId,
      status: state.status,
      liveValue,
      auxiliaryValue,
      acknowledgement: acknowledgement.details?.response,
    };
  } finally {
    await physical?.close?.().catch(() => undefined);
    database.close();
    project.database.close();
  }
}

async function sourceSnapshot(input) {
  if ((process.geteuid?.() ?? -1) !== 0) {
    throw new Error("Guest source snapshot acceptance requires root");
  }
  const release = exactAbsolute(input.get("--release"), "release");
  const runId = input.get("--run-id");
  if (!/^flow_[a-f0-9]{32}$/u.test(runId ?? "") || input.size !== 2) {
    throw new Error("Guest source snapshot requires one exact run id");
  }
  const [
    { workflowPrivilegedLaunchPolicyFromEnvironment },
    { normalizeWorkflowPrivilegedSourceSnapshot },
    { BtrfsNativeHelper },
    { stableJson },
  ] = await Promise.all([
    load(release, "src/runtime/privileged-run-binding.js"),
    load(release, "src/runtime/privileged-physical-broker.js"),
    load(release, "src/workspaces/btrfs-native.js"),
    load(release, "src/utils/stable-json.js"),
  ]);
  const policy = workflowPrivilegedLaunchPolicyFromEnvironment();
  const receiptPath = path.join(
    policy.bindingRoot,
    `${runId}.source-snapshot.json`,
  );
  const source = await fs.promises.readFile(receiptPath, "utf8");
  const receipt = normalizeWorkflowPrivilegedSourceSnapshot(
    JSON.parse(source),
  );
  const helper = new BtrfsNativeHelper({
    helperPath: path.join(
      release,
      "native",
      "workflow-btrfs-helper-client",
    ),
  });
  const snapshotRoots = [{
    objectRoot: receipt.objectRoot,
    snapshot: receipt.snapshot,
  }, ...receipt.auxiliaryRoots.map(root => ({
    objectRoot: root.objectRoot,
    snapshot: root.snapshot,
  }))];
  const filesystems = new Map();
  for (const root of snapshotRoots) {
    filesystems.set(
      [
        root.snapshot.filesystemUuid,
        root.snapshot.metadataUuid,
      ].join("\0"),
      root.objectRoot,
    );
  }
  await Promise.all([...filesystems.values()].map(root =>
    helper.sync(root)));
  const settledSnapshots = await Promise.all(snapshotRoots.map(root =>
    helper.inspect(root.objectRoot)));
  if (settledSnapshots.some((inspection, index) =>
    stableJson(inspection) !== stableJson(snapshotRoots[index].snapshot)
  )) {
    throw new Error(
      "Guest source snapshot inspection changed after filesystem sync",
    );
  }
  const liveValuePath = path.join(
    receipt.ancestorRoot,
    receipt.projectRelative === "."
      ? ""
      : receipt.projectRelative,
    "value.txt",
  );
  const snapshotValuePath = path.join(receipt.projectRoot, "value.txt");
  const [liveBefore, snapshotBefore] = await Promise.all([
    fs.promises.readFile(liveValuePath, "utf8"),
    fs.promises.readFile(snapshotValuePath, "utf8"),
  ]);
  if (
    liveBefore !== "before\n"
    || snapshotBefore !== "before\n"
    || !receipt.snapshot.readOnly
  ) {
    throw new Error("Guest source snapshot did not capture exact Q");
  }
  await fs.promises.writeFile(liveValuePath, "changed-after-q\n");
  const snapshotAfter = await fs.promises.readFile(
    snapshotValuePath,
    "utf8",
  );
  await fs.promises.writeFile(liveValuePath, liveBefore);
  if (snapshotAfter !== snapshotBefore) {
    throw new Error("Guest source snapshot changed with live project");
  }
  const auxiliarySnapshots = await Promise.all(
    receipt.auxiliaryRoots.map(async root => ({
      semanticPath: root.semanticPath,
      value: await fs.promises.readFile(
        path.join(root.projectRoot, "value.txt"),
        "utf8",
      ),
      readOnly: root.snapshot.readOnly,
    })),
  );
  return {
    format: "pi-workflow-privileged-source-snapshot-acceptance",
    productionAdmission: false,
    testAdmission: policy.admission,
    runId,
    objectId: receipt.objectId,
    projectRelative: receipt.projectRelative,
    cwdRelative: receipt.cwdRelative,
    snapshotValue: snapshotAfter,
    receiptHash: receipt.receiptHash,
    settledGenerations: settledSnapshots.map(
      inspection => inspection.generation,
    ),
    auxiliarySnapshots,
  };
}

async function terminalCleanup(input) {
  if ((process.geteuid?.() ?? -1) !== 0) {
    throw new Error("Guest terminal cleanup acceptance requires root");
  }
  await assertEffectiveCapabilityAbsent(1, "CAP_DAC_OVERRIDE");
  await assertEffectiveCapabilityAbsent(21, "CAP_SYS_ADMIN");
  const release = exactAbsolute(input.get("--release"), "release");
  const runId = input.get("--run-id");
  if (!/^flow_[a-f0-9]{32}$/u.test(runId ?? "") || input.size !== 2) {
    throw new Error("Guest terminal cleanup requires one exact run id");
  }
  const [
    { WorkflowRunDatabaseReader },
    { workflowPrivilegedLaunchPolicyFromEnvironment },
    {
      readWorkflowPrivilegedSourceSnapshot,
    },
    {
      reconcileWorkflowProposalTerminalCleanup,
      readWorkflowProposalTerminalCleanup,
    },
  ] = await Promise.all([
    load(release, "src/persistence/run-database.js"),
    load(release, "src/runtime/privileged-run-binding.js"),
    load(release, "src/runtime/privileged-physical-broker.js"),
    load(release, "src/runtime/proposal-terminal-cleanup.js"),
  ]);
  const policy = workflowPrivilegedLaunchPolicyFromEnvironment();
  const runDirectory = path.join(policy.runRoot, runId);
  const source = await readWorkflowPrivilegedSourceSnapshot(
    policy.bindingRoot,
    runId,
  );
  const database = WorkflowRunDatabaseReader.open(
    path.join(runDirectory, "run.sqlite"),
  );
  try {
    const receipt = await reconcileWorkflowProposalTerminalCleanup({
      runDir: runDirectory,
      database,
      bindingRoot: policy.bindingRoot,
      releaseRoot: policy.releaseRoot,
    });
    if (!receipt) {
      throw new Error("Guest run is not ready for terminal cleanup");
    }
  } finally {
    database.close();
  }
  const terminal = await readWorkflowProposalTerminalCleanup(
    policy.bindingRoot,
    runId,
  );
  const storageRoots = [
    path.join(source.storeRoot, "runs", runId),
    ...source.auxiliaryRoots.map(root => root.storageRoot),
  ];
  for (const storageRoot of storageRoots) {
    await fs.promises.lstat(storageRoot).then(
      () => {
        throw new Error(`Guest terminal storage survived: ${storageRoot}`);
      },
      error => {
        if (error?.code !== "ENOENT") throw error;
      },
    );
  }
  return {
    format: "pi-workflow-proposal-terminal-cleanup-acceptance",
    productionAdmission: false,
    testAdmission: policy.admission,
    runId,
    outcome: terminal.evidence.outcome,
    evidenceHash: terminal.evidence.evidenceHash,
    cleanupHash: terminal.cleanup.cleanupHash,
    selectedPaths: terminal.evidence.selectedPaths.map(entry => entry.path),
    retainedBodyCount: terminal.evidence.selectedPaths.filter(
      entry => entry.retainedBody,
    ).length,
    retiredObjectCount: terminal.cleanup.retiredObjectKeys.length,
    removedStorageRootCount: terminal.cleanup.removedStorageRoots.length,
  };
}

function execute(executable, argv) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, argv, {
      cwd: "/",
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: "/usr/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
    });
    let stderr = "";
    child.stderr.on("data", chunk => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", code => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `${executable} exited ${code}`));
    });
  });
}

function parseOptions(args) {
  const result = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!key?.startsWith("--") || !value || result.has(key)) {
      throw new Error("Invalid guest acceptance options");
    }
    result.set(key, value);
  }
  return result;
}

function exactAbsolute(value, label) {
  if (
    typeof value !== "string"
    || !path.isAbsolute(value)
    || path.resolve(value) !== value
    || value.includes("\0")
  ) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function requiredTool(tools, name) {
  const tool = tools.find(candidate => candidate.name === name);
  if (!tool) throw new Error(`Missing acceptance tool ${name}`);
  return tool;
}

async function assertEffectiveCapabilityAbsent(number, name) {
  const status = await fs.promises.readFile("/proc/self/status", "utf8");
  const value = /^CapEff:\s*([a-f0-9]+)$/imu.exec(status)?.[1];
  if (
    !value
    || (BigInt(`0x${value}`) & (1n << BigInt(number))) !== 0n
  ) {
    throw new Error(`Guest acceptance unexpectedly retains ${name}`);
  }
}

async function assertAllCapabilitySetsEmpty() {
  const status = await fs.promises.readFile("/proc/self/status", "utf8");
  const capabilities = {};
  const noNewPrivileges = /^NoNewPrivs:\s*1$/mu.test(status);
  if (!noNewPrivileges) {
    throw new Error("Guest semantic acceptance lacks no-new-privileges");
  }
  for (const name of [
    "CapInh",
    "CapPrm",
    "CapEff",
    "CapBnd",
    "CapAmb",
  ]) {
    const value = new RegExp(`^${name}:\\s*([a-f0-9]+)$`, "imu")
      .exec(status)?.[1];
    if (!value || BigInt(`0x${value}`) !== 0n) {
      throw new Error(
        `Guest semantic acceptance retained ${name}`,
      );
    }
    capabilities[name] = value;
  }
  return {
    uid: process.geteuid(),
    gid: process.getegid(),
    noNewPrivileges,
    capabilities,
  };
}

async function load(root, relative) {
  return await import(`${path.join(root, relative)}?acceptance=${Date.now()}`);
}
