import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { isBuiltin } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import ts from "typescript";
import { removeOwnedBuildTree } from "./release-io.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceRoot = path.join(root, "src");
const output = path.join(root, "dist");
const temporary = await fs.promises.mkdtemp(path.join(root, ".dist-"));
const runtimeDependencyPackages = await dependencyPackageRoots();
const sourceHash = await releaseSourceHash();
const runtimeVersion = sourceHash.slice("sha256:".length, "sha256:".length + 32);
const piExtensionLoader = path.join(
  root,
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
  "dist",
  "core",
  "extensions",
  "loader.js",
);

// A listed file preserves this fixed mount target through the installer's
// inventory-only copies. An empty build directory is not part of approval.
await fs.promises.mkdir(path.join(temporary, "capsule"), { mode: 0o755 });
const capsuleMountpoint = path.join(temporary, "capsule", ".mountpoint");
await fs.promises.writeFile(capsuleMountpoint,
  "Reserved for the root-issued capsule mount; hidden after attachment.\n",
  { flag: "wx", mode: 0o444 });
await fs.promises.chmod(capsuleMountpoint, 0o444);

try {
  for (const sourcePath of await files(sourceRoot)) {
    const relative = path.relative(root, sourcePath);
    if (sourcePath.endsWith(".d.ts") || sourcePath.endsWith(".flow.ts")) continue;
    if (sourcePath.endsWith(".ts")) {
      await emitTypeScript(
        sourcePath,
        path.join(temporary, relative.replace(/\.ts$/u, ".js")),
        runtimeVersion,
      );
    } else if (sourcePath.endsWith(".js")) {
      await copyJavaScript(
        sourcePath,
        path.join(temporary, relative),
        runtimeVersion,
      );
    }
  }

  await copy(path.join(root, "workflow-api.d.ts"), path.join(temporary, "workflow-api.d.ts"));
  await fs.promises.cp(path.join(sourceRoot, "builtins"), path.join(temporary, "src", "builtins"), {
    recursive: true,
  });
  await fs.promises.cp(
    path.join(root, "systemd"),
    path.join(temporary, "systemd"),
    { recursive: true },
  );
  await assertControlWorkerRuntimeApiHash(temporary);
  const bundledRuntime = await bundlePrivilegedRuntime(temporary);
  const native = name => path.join(temporary, "native", name);
  const source = name => path.join(root, "native", name);
  for (const [name, flags] of [
    ["workflow-private-scoped-worker", ["-DPI_SEMANTIC_WORKER", "-DPI_SDK_WORKER"]],
    ["workflow-private-command-worker", ["-DPI_SEMANTIC_WORKER", "-DPI_SDK_WORKER", "-DPI_COMMAND_WORKER"]],
    ["workflow-private-scoped-control", ["-DPI_SEMANTIC_WORKER", "-DPI_SDK_WORKER", "-DPI_SCOPED_CONTROL"]],
  ]) {
    await compileNativeProgram(source("workflow-private-worker.c"), native(name), [...flags, "-Wno-conversion"]);
  }
  await compileNativeProgram(source("workflow-private-quota.c"), native("workflow-private-quota"), ["-lcrypto"]);
  await compileNativeProgram(source("workflow-host-inference.c"), native("workflow-host-inference"));
  const storagePolicyModule = await import(pathToFileURL(path.join(
    temporary,
    "src",
    "workspaces",
    "storage-policy.js",
  )).href);
  const storagePolicyHash =
    storagePolicyModule.WORKFLOW_STORAGE_POLICY_HASH;
  const maximumRunExclusiveBytes =
    storagePolicyModule.WORKFLOW_STORAGE_POLICY.qgroup
      .maximumExclusiveBytesPerRunAndFilesystem;
  const inventory = storagePolicyModule.WORKFLOW_STORAGE_POLICY.inventory;
  if (
    !/^sha256:[a-f0-9]{64}$/u.test(storagePolicyHash)
    || !Number.isSafeInteger(maximumRunExclusiveBytes)
    || maximumRunExclusiveBytes < 1
    || [inventory.maximumEntries, inventory.maximumAggregateLogicalBytes,
      inventory.maximumFileLogicalBytes, inventory.maximumDepth]
      .some(value => !Number.isSafeInteger(value) || value < 1)
  ) {
    throw new Error("Workflow storage policy is invalid");
  }
  const nativeStoragePolicyArguments = [
    `-DWORKFLOW_STORAGE_POLICY_HASH="${storagePolicyHash}"`,
    `-DWORKFLOW_RUN_QUOTA_MAXIMUM_EXCLUSIVE=${
      maximumRunExclusiveBytes
    }ULL`,
    `-DWORKFLOW_INVENTORY_MAXIMUM_ENTRIES=${inventory.maximumEntries}`,
    `-DWORKFLOW_INVENTORY_MAXIMUM_AGGREGATE_BYTES=${inventory.maximumAggregateLogicalBytes}ULL`,
    `-DWORKFLOW_INVENTORY_MAXIMUM_FILE_BYTES=${inventory.maximumFileLogicalBytes}ULL`,
    `-DWORKFLOW_INVENTORY_MAXIMUM_DEPTH=${inventory.maximumDepth}`,
    "-lcrypto",
  ];
  const helperSource = source("workflow-btrfs-helper.c");
  const helper = native("workflow-btrfs-helper");
  const helperWorker = native("workflow-btrfs-helper-worker");
  const helperClient = native("workflow-btrfs-helper-client");
  const physicalWorkerClientSource = source("workflow-physical-worker-client.c");
  const quotaClientSource = source("workflow-btrfs-quota-client.c");
  const quotaClient = native("workflow-btrfs-quota-client");
  const physicalBrokerSource = source("workflow-physical-broker.c");
  const physicalBroker = native("workflow-physical-broker");
  const systemdManagerSource = source("workflow-systemd-manager.c");
  const systemdManagerWorker = native("workflow-systemd-manager-worker");
  const systemdUserManager = native("workflow-systemd-user-manager");
  await compileNativeProgram(helperSource, helper, nativeStoragePolicyArguments);
  await fs.promises.copyFile(helper, helperWorker);
  await fs.promises.chmod(helperWorker, 0o755);
  await compileNativeProgram(physicalWorkerClientSource, helperClient, ['-DWORKER_ROLE="btrfs"']);
  await compileNativeProgram(quotaClientSource, quotaClient);
  await compileNativeProgram(physicalBrokerSource, physicalBroker, nativeStoragePolicyArguments);
  await compileNativeProgram(systemdManagerSource, systemdManagerWorker, ["-lsystemd"]);
  await compileNativeProgram(systemdManagerSource, systemdUserManager, ["-DWORKFLOW_USER_MANAGER=1", "-lsystemd"]);
  await fs.promises.writeFile(
    native("btrfs-helper.json"),
    `${JSON.stringify({
      format: "pi-workflow-btrfs-native-helper",
      sourceSha256: await sha256File(helperSource),
      helper: "workflow-btrfs-helper",
      helperSha256: await sha256File(helper),
      maximumFileBytes: inventory.maximumFileLogicalBytes,
      maximumXattrsPerObject: 64,
      maximumXattrBytesPerObject: 256 * 1024,
      bootstrap: {
        maximumEntries: inventory.maximumEntries,
        maximumAggregateBytes: inventory.maximumAggregateLogicalBytes,
        maximumDepth: inventory.maximumDepth,
        maximumGitPointerBytes: 8 * 1024,
        sourceKinds: ["directory", "regular-file", "symbolic-link"],
        sourceAccess: "readable-by-storage-user-any-owner-any-link-count",
        exclusions: "stdin-nul-separated-exact-paths",
        destinationInodes: "fresh-inode-reflink-or-copy",
        finalState: "read-only-subvolume",
      },
    }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  // Root-only socket: ordinary storage admission inside the privileged
  // launcher is its sole client. Quota and one fixed Btrfs worker, nothing else.
  await fs.promises.writeFile(
    native("privileged-physical-api.json"),
    `${stableJson({
      format: "pi-workflow-privileged-physical-api",
      formatVersion: 2,
      productionAdmission: false,
      socket: {
        path: "/run/pi-workflows/physical.sock",
        type: "SOCK_SEQPACKET",
        peers: [{ uid: 0, gid: 0 }],
        maximumRequestBytes: 64 * 1024,
      },
      broker: {
        sourceSha256: await sha256File(physicalBrokerSource),
        commonSourceSha256: await sha256File(source("workflow-btrfs-broker-common.h")),
        storagePolicySourceSha256: await sha256File(source("workflow-storage-policy.h")),
        file: "workflow-physical-broker",
        sha256: await sha256File(physicalBroker),
        capabilities: [
          "CAP_CHOWN",
          "CAP_DAC_OVERRIDE",
          "CAP_DAC_READ_SEARCH",
          "CAP_FOWNER",
          "CAP_SETGID",
          "CAP_SETFCAP",
          "CAP_SETPCAP",
          "CAP_SETUID",
          "CAP_SYS_ADMIN",
        ],
      },
      operations: [
        {
          operation: "manage-run-quota",
          protocol:
            "quota-v2-peer-bound-run-and-broker-derived-policy",
          clientSourceSha256: await sha256File(quotaClientSource),
          clientFile: "workflow-btrfs-quota-client",
          clientSha256: await sha256File(quotaClient),
          policyHash: storagePolicyHash,
          availability: "existing-traditional-qgroups-only",
          qgroupAuthority:
            "sha256-run-filesystem-policy-level-1",
          maximumExclusiveBytes: String(maximumRunExclusiveBytes),
          commands: [
            "ensure",
            "inspect",
            "inspect-member",
            "remove",
          ],
          inheritedDescriptors: ["root"],
          callerCapabilities: [],
        },
        {
          operation: "execute-reviewed-btrfs-worker",
          protocol: "exec-v1-fixed-btrfs-worker-and-inherited-fds",
          clientSourceSha256: await sha256File(physicalWorkerClientSource),
          clientFile: "workflow-btrfs-helper-client",
          clientSha256: await sha256File(helperClient),
          workerSourceSha256: await sha256File(helperSource),
          workerFile: "workflow-btrfs-helper-worker",
          workerSha256: await sha256File(helperWorker),
          callerCapabilities: [],
        },
      ],
    })}\n`,
    { encoding: "utf8", mode: 0o644 },
  );
  await fs.promises.writeFile(
    native("systemd-manager.json"),
    `${stableJson({
      format: "pi-workflow-reviewed-systemd-manager",
      formatVersion: 2,
      productionAdmission: false,
      sourceSha256: await sha256File(systemdManagerSource),
      workerFile: "workflow-systemd-manager-worker",
      workerSha256: await sha256File(systemdManagerWorker),
      bus: {
        destination: "org.freedesktop.systemd1",
        managerPath: "/org/freedesktop/systemd1",
        managerInterface: "org.freedesktop.systemd1.Manager",
        transport: "sd-bus-system",
      },
      methods: [
        "FreezeUnit",
        "GetUnit",
        "KillUnit",
        "ResetFailedUnit",
        "StartTransientUnit",
        "StopUnit",
        "ThawUnit",
      ],
      commands: [
        "freeze",
        "inspect",
        "kill-kill",
        "kill-term",
        "launch-private",
        "reset-failed",
        "stop",
        "thaw",
        "wait",
      ],
      privateOwner: {
        uid: 0,
        gid: 0,
        slice: "system.slice",
        delegate: true,
        killMode: "mixed",
        noNewPrivileges: true,
      },
    })}\n`,
    { encoding: "utf8", mode: 0o644 },
  );
  await fs.promises.writeFile(
    native("systemd-user-manager.json"),
    `${stableJson({
      format: "pi-workflow-reviewed-user-systemd-manager",
      formatVersion: 1,
      sourceSha256: await sha256File(systemdManagerSource),
      file: "workflow-systemd-user-manager",
      sha256: await sha256File(systemdUserManager),
      identity: { uid: 1000, gid: 1000, capabilities: [] },
      bus: {
        destination: "org.freedesktop.systemd1",
        managerPath: "/org/freedesktop/systemd1",
        managerInterface: "org.freedesktop.systemd1.Manager",
        transport: "sd-bus-user",
      },
      units: [
        "coordinator",
        "agent",
        "command",
        "verification",
        "measurement",
      ],
      commands: [
        "inspect",
        "kill-kill",
        "kill-term",
        "manager-state",
        "reset-failed",
        "stop",
        "wait",
      ],
      waits: {
        mechanism: "PropertiesChanged-and-UnitRemoved",
        polling: false,
        conditions: ["absent", "inactive", "started", "terminal"],
      },
    })}\n`,
    { encoding: "utf8", mode: 0o644 },
  );
  const privilegedLauncherSource = source("workflow-privileged-launcher.c");
  const privilegedLauncher = native("workflow-privileged-launcher");
  await compileNativeProgram(privilegedLauncherSource, privilegedLauncher, ["-lsystemd"]);
  await compileNativeProgram(source("workflow-fsverity.c"), native("workflow-fsverity"));
  const privilegedLauncherEntry = path.join(
    temporary,
    "src",
    "runtime",
    "privileged-launcher-entry.js",
  );
  await fs.promises.writeFile(
    native("privileged-launch.json"),
    `${JSON.stringify({
      format: "pi-workflow-privileged-launch-native",
      formatVersion: 1,
      productionAdmission: false,
      protocol: "launch-v1-stop-v1-storage-v1-or-reconcile-v1-run-id-only",
      peer: { uid: 1000, gid: 1000 },
      socket: "/run/pi-workflows/launch.sock",
      launcher: {
        sourceSha256: await sha256File(privilegedLauncherSource),
        file: "workflow-privileged-launcher",
        sha256: await sha256File(privilegedLauncher),
      },
      entry: {
        file: "../src/runtime/privileged-launcher-entry.js",
        sha256: await sha256File(privilegedLauncherEntry),
      },
    }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  await fs.promises.writeFile(
    path.join(temporary, "native", "proposal-workflows.json"),
    `${stableJson(await proposalWorkflowAuthority(temporary))}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  await fs.promises.writeFile(
    path.join(temporary, "runtime.json"),
    `${JSON.stringify({
      format: "pi-workflow-runtime",
      version: runtimeVersion,
      sourceHash,
    })}\n`,
    "utf8",
  );
  const releaseBody = {
    format: "pi-workflow-release",
    formatVersion: 2,
    productionAdmission: false,
    sourceHash,
    runtimeVersion,
    bundledRuntime,
    agentResourcePolicy: await agentResourcePolicy(temporary),
    dependencies: await (await import(pathToFileURL(path.join(
      temporary,
      "src",
      "runtime",
      "release-manifest.js",
    )).href)).inspectWorkflowReleaseDependencies(
      path.join(root, "node_modules"),
      runtimeDependencyPackages,
    ),
    files: await releaseFiles(temporary),
  };
  await fs.promises.writeFile(
    path.join(temporary, "release.json"),
    `${stableJson({
      ...releaseBody,
      releaseHash: stableHash(releaseBody),
    })}\n`,
    { encoding: "utf8", mode: 0o600 },
  );

  await fs.promises.rm(output, { recursive: true, force: true });
  await fs.promises.rename(temporary, output);
} catch (error) {
  await removeOwnedBuildTree(temporary);
  throw error;
}

async function agentResourcePolicy(releaseRoot) {
  const module = await import(pathToFileURL(path.join(
    releaseRoot,
    "src",
    "agents",
    "resource-capsule-policy.js",
  )).href);
  const packageManifest = JSON.parse(await fs.promises.readFile(path.join(
    root,
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "package.json",
  ), "utf8"));
  if (packageManifest.version !== module.agentCapsulePiVersion()) {
    throw new Error(
      "Agent capsule policy differs from the pinned Pi package",
    );
  }
  await assertPinnedToolSchemas(releaseRoot);
  const body = {
    format: "pi-workflow-agent-resource-policy",
    formatVersion: 1,
    piVersion: module.agentCapsulePiVersion(),
    loaderMode: "virtual-modules-no-native",
    virtualModulesHash: module.agentCapsuleVirtualModulesHash(),
  };
  return { ...body, policyHash: stableHash(body) };
}

/** The SDK worker refuses a built-in tool whose schema hash differs from
 * admitted authority. Refuse that drift here, at build time, instead. */
async function assertPinnedToolSchemas(releaseRoot) {
  const load = file => import(pathToFileURL(path.join(releaseRoot, "src", file)).href);
  const [{ sdkAgentWorkerDescriptor }, hashes, sdk] = await Promise.all([
    load("agents/sdk-descriptor.js"),
    load("utils/hashes.js"),
    import("@earendil-works/pi-coding-agent"),
  ]);
  const pinned = new Map(sdkAgentWorkerDescriptor().toolCatalog.map(tool => [tool.name, tool.schemaHash]));
  for (const create of [sdk.createReadTool, sdk.createBashTool, sdk.createGrepTool, sdk.createFindTool,
    sdk.createLsTool, sdk.createEditTool, sdk.createWriteTool]) {
    const tool = create("/");
    const actual = hashes.stableHash(tool.parameters).slice(7);
    if (pinned.get(tool.name) !== actual) {
      throw new Error(`Pinned ${tool.name} tool schema differs from the bundled Pi SDK: ${actual}`);
    }
  }
}

async function bundlePrivilegedRuntime(releaseRoot) {
  const output = path.join(root, `.bundle-${process.pid}`);
  await fs.promises.rm(output, { recursive: true, force: true });
  await fs.promises.mkdir(output, { recursive: true });
  const entryPoints = {
    "src/agents/host-inference-entry": path.join(releaseRoot, "src", "agents", "host-inference-entry.js"),
    "src/agents/private-scoped-sdk-entry": path.join(releaseRoot, "src", "agents", "private-scoped-sdk-entry.js"),
    "src/runtime/private-scoped-control-entry": path.join(releaseRoot, "src", "runtime", "private-scoped-control-entry.js"),
    "src/runtime/private-command-entry": path.join(releaseRoot, "src", "runtime", "private-command-entry.js"),
    "src/runtime/coordinator-entry": path.join(
      releaseRoot,
      "src",
      "runtime",
      "coordinator-entry.js",
    ),
    "src/runtime/privileged-launcher-entry": path.join(
      releaseRoot,
      "src",
      "runtime",
      "privileged-launcher-entry.js",
    ),
    "src/runtime/control-worker": path.join(
      releaseRoot,
      "src",
      "runtime",
      "control-worker.js",
    ),
    "src/agents/image-resize-worker": path.join(
      root,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "utils",
      "image-resize-worker.js",
    ),
  };
  const entrypaths = Object.keys(entryPoints)
    .map(value => `${value}.js`)
    .sort();
  try {
    for (const [entryName, entryPoint] of Object.entries(entryPoints)) {
      const bundled = await esbuild({
        entryPoints: { [entryName]: entryPoint },
        outdir: output,
        entryNames: "[dir]/[name]",
        bundle: true,
        format: "esm",
        platform: "node",
        target: "node22.19",
        minify: true,
        legalComments: "none",
        treeShaking: true,
        charset: "utf8",
        logLevel: "warning",
        metafile: true,
        define: {
          "globalThis.PI_WORKFLOW_SEALED_RUNTIME": "true",
        },
        plugins: [sealedExtensionVirtualModulesPlugin(entryName === "src/agents/private-scoped-sdk-entry")],
        banner: {
          js: [
            "import { createRequire as __piCreateRequire } from \"node:module\";",
            "import { fileURLToPath as __piFileURLToPath } from \"node:url\";",
            "import { dirname as __piDirname } from \"node:path\";",
            "const require = __piCreateRequire(import.meta.url);",
            "const __filename = __piFileURLToPath(import.meta.url);",
            "const __dirname = __piDirname(__filename);",
          ].join(""),
        },
      });
      assertClosedRuntimeBundle(bundled.metafile, entryName);
      if (entryName === "src/runtime/privileged-launcher-entry") {
        assertClosedPrivilegedLauncherBundle(bundled.metafile);
      }
    }
    await sealedExtensionLoaderProbe(output, entryPoints);
    const photonSource = path.join(
      root,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "node_modules",
      "@silvia-odwyer",
      "photon-node",
      "photon_rs_bg.wasm",
    );
    const photonRelative = "src/agents/photon_rs_bg.wasm";
    await copy(photonSource, path.join(output, photonRelative));
    const typeScriptLibRelative = "runtime/typescript-libs.json";
    const typeScriptLibRoot = path.join(
      root,
      "node_modules",
      "typescript",
      "lib",
    );
    const typeScriptLibFiles = [];
    for (const source of (await files(typeScriptLibRoot)).filter(file =>
      /^lib(?:\.[a-z0-9]+)*\.d\.ts$/u.test(path.basename(file))
    ).sort()) {
      typeScriptLibFiles.push({
        name: path.basename(source),
        source: await fs.promises.readFile(source, "utf8"),
      });
    }
    if (typeScriptLibFiles.length < 100 || typeScriptLibFiles.length > 128) {
      throw new Error("TypeScript runtime library set changed shape");
    }
    const typeScriptLibBody = {
      format: "pi-workflow-typescript-libraries",
      formatVersion: 1,
      typescriptVersion: ts.version,
      files: typeScriptLibFiles,
    };
    await fs.promises.mkdir(
      path.dirname(path.join(output, typeScriptLibRelative)),
      { recursive: true },
    );
    await fs.promises.writeFile(
      path.join(output, typeScriptLibRelative),
      `${stableJson({
        ...typeScriptLibBody,
        catalogHash: stableHash(typeScriptLibBody),
      })}\n`,
      "utf8",
    );
    const bundledFiles = await files(output);
    const artifacts = [];
    for (const source of bundledFiles) {
      const relative = path.relative(output, source);
      const target = path.join(releaseRoot, relative);
      await copy(source, target);
      await fs.promises.chmod(target, 0o644);
      const status = await fs.promises.lstat(target);
      artifacts.push({
        path: relative,
        sha256: await sha256File(target),
        bytes: status.size,
      });
    }
    artifacts.sort((left, right) => left.path.localeCompare(right.path));
    if (
      artifacts.length !== entrypaths.length + 2
      || entrypaths.some(entry =>
        !artifacts.some(artifact => artifact.path === entry))
      || !artifacts.some(artifact => artifact.path === photonRelative)
      || !artifacts.some(artifact =>
        artifact.path === typeScriptLibRelative)
    ) {
      throw new Error("Privileged runtime bundle changed artifact shape");
    }
    const artifactBody = {
      format: "pi-workflow-runtime-artifact-tree",
      artifacts,
    };
    return {
      format: "pi-workflow-bundled-runtime",
      formatVersion: 1,
      bundler: {
        name: "esbuild",
        version: "0.28.1",
        optionsHash: stableHash({
          bundle: true,
          format: "esm",
          platform: "node",
          target: "node22.19",
          minify: true,
          splitting: false,
        }),
      },
      entrypoints: entrypaths,
      assets: [photonRelative, typeScriptLibRelative].sort(),
      artifactCount: artifacts.length,
      bytes: artifacts.reduce((total, artifact) =>
        total + artifact.bytes, 0),
      treeHash: stableHash(artifactBody),
    };
  } finally {
    await fs.promises.rm(output, { recursive: true, force: true });
  }
}

async function assertControlWorkerRuntimeApiHash(releaseRoot) {
  const language = await import(pathToFileURL(path.join(
    releaseRoot,
    "src",
    "definition",
    "workflow-language.js",
  )).href);
  const expected = language.WORKFLOW_RUNTIME_API_HASH;
  const workerPath = path.join(
    releaseRoot,
    "src",
    "runtime",
    "control-worker.js",
  );
  const source = await fs.promises.readFile(workerPath, "utf8");
  const matches = [...source.matchAll(
    /const RUNTIME_API_HASH = "(sha256:[a-f0-9]{64})";/gu,
  )];
  if (
    !/^sha256:[a-f0-9]{64}$/u.test(expected)
    || matches.length !== 1
    || matches[0][1] !== expected
  ) {
    throw new Error(
      "Workflow control worker runtime API hash differs from the reviewed language",
    );
  }
}

function assertClosedRuntimeBundle(metafile, entryName) {
  if (!metafile || typeof metafile !== "object") {
    throw new Error(`Runtime bundle ${entryName} lacks dependency evidence`);
  }
  const optionalPackageProbes = new Set([
    "bufferutil",
    "source-map-support",
    "supports-color",
    "utf-8-validate",
  ]);
  const external = Object.values(metafile.outputs).flatMap(output =>
    output.imports.filter(entry =>
      entry.external
      && !isBuiltin(entry.path)
      && !optionalPackageProbes.has(entry.path)
    ).map(entry => entry.path)
  );
  if (external.length > 0) {
    throw new Error(
      `Runtime bundle ${entryName} has external dependencies: ${
        [...new Set(external)].sort().slice(0, 8).join(", ")
      }`,
    );
  }
  if (entryName === "src/agents/host-inference-entry") {
    // Opaque SDK OAuth imports are absent from output.imports. Require the
    // public static registry and concrete flows in the sealed host bundle.
    const inputs = Object.keys(metafile.inputs).map(input => input.replaceAll("\\", "/"));
    for (const file of ["bun-oauth.js", "auth/oauth/openai-codex.js", "auth/oauth/anthropic.js"]) {
      if (!inputs.some(input => input.endsWith(`/@earendil-works/pi-ai/dist/${file}`))) {
        throw new Error(`Host inference bundle lacks static OAuth dependency: ${file}`);
      }
    }
  }
}

function assertClosedPrivilegedLauncherBundle(metafile) {
  if (!metafile || typeof metafile !== "object") {
    throw new Error("Privileged launcher bundle lacks dependency evidence");
  }
  const forbidden = Object.keys(metafile.inputs).filter(input =>
    /(?:^|[/\\])node_modules[/\\](?:@earendil-works|@mariozechner)[/\\]pi-/u
      .test(input)
  );
  if (forbidden.length > 0) {
    throw new Error(
      `Privileged launcher bundle reached Pi runtime packages: ${
        forbidden.slice(0, 8).join(", ")
      }`,
    );
  }
}

async function sealedExtensionLoaderProbe(outputRoot, entryPoints) {
  const worker = path.join(
    outputRoot,
    "src",
    "agents",
    "private-scoped-sdk-entry.js",
  );
  const source = await fs.promises.readFile(worker, "utf8");
  const markers = [
    "tryNative:!1",
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-tui",
    "typebox",
  ];
  for (const marker of markers) {
    if (!source.includes(marker)) {
      throw new Error(
        `Sealed agent extension loader probe lost ${marker}`,
      );
    }
  }
  const loaded = await fs.promises.realpath(piExtensionLoader);
  const expected = await fs.promises.realpath(path.join(
    root,
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "core",
    "extensions",
    "loader.js",
  ));
  if (
    loaded !== expected
    || !entryPoints["src/agents/private-scoped-sdk-entry"]
  ) {
    throw new Error("Sealed extension loader probe changed realpath authority");
  }
  const probeRoot = path.join(
    os.tmpdir(),
    `.pi-workflow-sealed-loader-probe-${process.pid}`,
  );
  await fs.promises.rm(probeRoot, { recursive: true, force: true });
  try {
    const fixture = path.join(probeRoot, "capsule");
    const dependency = path.join(
      fixture,
      "node_modules",
      "capsule-probe-dependency",
    );
    await fs.promises.mkdir(dependency, { recursive: true });
    await fs.promises.writeFile(
      path.join(dependency, "package.json"),
      `${JSON.stringify({
        name: "capsule-probe-dependency",
        type: "module",
        exports: "./index.js",
      })}\n`,
    );
    await fs.promises.writeFile(
      path.join(dependency, "index.js"),
      'export const marker = "capsule-only";\n',
    );
    const extension = path.join(fixture, "extension.ts");
    await fs.promises.writeFile(extension, [
      'import * as PiAgent from "@earendil-works/pi-coding-agent";',
      'import * as PiAi from "@earendil-works/pi-ai";',
      'import * as PiTui from "@earendil-works/pi-tui";',
      'import { Type } from "typebox";',
      'import { marker } from "capsule-probe-dependency";',
      "export default function (pi) {",
      '  if (marker !== "capsule-only"',
      "      || Object.keys(PiAgent).length === 0",
      "      || Object.keys(PiAi).length === 0",
      "      || Object.keys(PiTui).length === 0) throw new Error(\"virtual module probe failed\");",
      "  pi.registerTool({",
      '    name: "sealed_probe", label: "Sealed probe",',
      '    description: "Build-only sealed extension loader probe",',
      "    parameters: Type.Object({}),",
      '    async execute() { return { content: [{ type: "text", text: "ok" }] }; },',
      "  });",
      "}",
      "",
    ].join("\n"));
    const rejected = path.join(fixture, "ambient.ts");
    await fs.promises.writeFile(
      rejected,
      'import "typescript"; export default function () {}\n',
    );
    const probeEntry = path.join(probeRoot, "probe.mjs");
    await fs.promises.writeFile(probeEntry, [
      `import { loadExtensions } from ${JSON.stringify(piExtensionLoader)};`,
      "const [extensionPath, rejectedPath, cwd] = process.argv.slice(2);",
      "const loaded = await loadExtensions([extensionPath], cwd);",
      "if (loaded.errors.length !== 0 || loaded.extensions.length !== 1",
      '    || !loaded.extensions[0].tools.has("sealed_probe")) {',
      '  throw new Error(`sealed extension fixture failed: ${JSON.stringify(loaded.errors)}`);',
      "}",
      "const ambient = await loadExtensions([rejectedPath], cwd);",
      "if (ambient.errors.length !== 1 || ambient.extensions.length !== 0) {",
      '  throw new Error("sealed extension loader reached ambient node_modules");',
      "}",
      "",
    ].join("\n"));
    const probeOutput = path.join(probeRoot, "probe-bundle.mjs");
    await esbuild({
      entryPoints: [probeEntry],
      outfile: probeOutput,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node22.19",
      minify: true,
      legalComments: "none",
      treeShaking: true,
      charset: "utf8",
      logLevel: "warning",
      define: {
        "globalThis.PI_WORKFLOW_SEALED_RUNTIME": "true",
      },
      plugins: [sealedExtensionVirtualModulesPlugin(true)],
      banner: {
        js: [
          "import { createRequire as __piCreateRequire } from \"node:module\";",
          "const require = __piCreateRequire(import.meta.url);",
        ].join(""),
      },
    });
    await runProbe(probeOutput, [extension, rejected, fixture], fixture);
  } finally {
    await fs.promises.rm(probeRoot, { recursive: true, force: true });
  }
}

async function runProbe(program, args, cwd) {
  await new Promise((resolve, reject) => {
    let stderr = "";
    let settled = false;
    const child = spawn("/usr/bin/node", [program, ...args], {
      cwd,
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        HOME: cwd,
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        PATH: "/usr/bin",
        PI_OFFLINE: "1",
      },
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => {
      stderr += chunk;
      if (stderr.length > 16 * 1024) stderr = stderr.slice(-16 * 1024);
    });
    const timer = setTimeout(() => {
      if (settled) return;
      child.kill("SIGKILL");
      reject(new Error("Sealed extension loader probe timed out"));
    }, 30_000);
    child.once("error", error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(
        `Sealed extension loader probe failed (${signal ?? code ?? "unknown"}): ${stderr.trim()}`,
      ));
    });
  });
}

function sealedExtensionVirtualModulesPlugin(required) {
  let patched = false;
  return {
    name: "sealed-extension-virtual-modules",
    setup(build) {
      build.onLoad({ filter: /[/\\]core[/\\]extensions[/\\]loader\.js$/ },
        async args => {
          const [loadedPath, expectedPath] = await Promise.all([
            fs.promises.realpath(args.path),
            fs.promises.realpath(piExtensionLoader),
          ]);
          if (loadedPath !== expectedPath) {
            return undefined;
          }
          const source = await fs.promises.readFile(args.path, "utf8");
          // Embedded mode selects jiti/static plus virtual modules with
          // tryNative: false: extensions see only the sealed SDK bundle.
          const needle =
            "const usesEmbeddedModules = isBunBinary || isNodeSeaBinary || isBundledNode;";
          const replacement =
            "const usesEmbeddedModules = isBunBinary || isNodeSeaBinary || isBundledNode || globalThis.PI_WORKFLOW_SEALED_RUNTIME === true;";
          if (source.split(needle).length !== 2) {
            throw new Error(
              "Pi extension loader virtual-module boundary changed shape",
            );
          }
          if (patched) {
            throw new Error(
              "Pi extension loader virtual-module boundary was patched twice",
            );
          }
          patched = true;
          return {
            contents: source.replace(needle, replacement),
            loader: "js",
          };
        });
      build.onEnd(() => {
        if (required && !patched) {
          throw new Error(
            "Sealed build did not patch the real Pi extension loader",
          );
        }
      });
    },
  };
}

async function compileNativeProgram(sourcePath, targetPath, libraries = []) {
  await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
  const argv = [
    "-std=c17",
    "-O2",
    "-D_FORTIFY_SOURCE=3",
    "-fstack-protector-strong",
    "-fPIE",
    "-pie",
    "-Wall",
    "-Wextra",
    "-Werror",
    "-Wformat=2",
    "-Wconversion",
    "-Wl,-z,relro,-z,now,-z,noexecstack",
    "-o",
    targetPath,
    sourcePath,
    ...libraries,
  ];
  await new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/cc", argv, {
      cwd: root,
      stdio: ["ignore", "inherit", "inherit"],
      env: { PATH: "/usr/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Native Btrfs helper build failed (${signal ?? code ?? "unknown"})`));
    });
  });
  await fs.promises.chmod(targetPath, 0o755);
}

async function proposalWorkflowAuthority(releaseRoot) {
  const { WorkflowRegistry } = await import(pathToFileURL(path.join(
    releaseRoot,
    "src",
    "registry",
    "structured-workflows.js",
  )).href);
  const {
    workflowProposalAuthority,
  } = await import(pathToFileURL(path.join(
    releaseRoot,
    "src",
    "proposals",
    "workflow-authority.js",
  )).href);
  const emptyUserRoot = path.join(releaseRoot, ".empty-workflows");
  await fs.promises.mkdir(emptyUserRoot);
  const registry = new WorkflowRegistry();
  await registry.refresh(releaseRoot, {
    builtinDir: path.join(releaseRoot, "src", "builtins"),
    userDir: emptyUserRoot,
    includeProject: false,
    apiPath: path.join(releaseRoot, "workflow-api.d.ts"),
  });
  await fs.promises.rmdir(emptyUserRoot);
  if (registry.listInvalid().length !== 0) {
    throw new Error("Proposal workflow release authority has invalid built-ins");
  }
  const workflows = registry.list().flatMap(definition => {
    const proposalAuthority = workflowProposalAuthority(
      definition.parsed.review.capabilities,
    );
    return proposalAuthority === "ordinary"
      ? []
      : [{
          workflowId: definition.id,
          proposalAuthority,
          sourceHash: definition.sourceHash,
          executableSourceHash:
            definition.parsed.transform.executableSourceHash,
          definitionHash: definition.definitionHash,
        }];
  }).sort((left, right) => left.workflowId.localeCompare(right.workflowId));
  const body = {
    format: "pi-workflow-proposal-release-authority",
    formatVersion: 2,
    workflows,
  };
  return {
    ...body,
    authorityHash: stableHash(body),
  };
}

async function sha256File(file) {
  const hash = crypto.createHash("sha256");
  hash.update(await fs.promises.readFile(file));
  return `sha256:${hash.digest("hex")}`;
}

async function releaseSourceHash() {
  const inputs = [
    ...await files(sourceRoot),
    ...await files(path.join(root, "native")),
    ...await files(path.join(root, "systemd")),
    path.join(root, "workflow-api.d.ts"),
    path.join(root, "package.json"),
    path.join(root, "package-lock.json"),
    ...await files(path.join(root, "scripts")),
  ].sort((left, right) =>
    path.relative(root, left).localeCompare(path.relative(root, right)));
  const hash = crypto.createHash("sha256");
  for (const file of inputs) {
    const relative = path.relative(root, file);
    const body = await fs.promises.readFile(file);
    hash.update(`${relative}\0${body.length}\0`, "utf8");
    hash.update(body);
    hash.update("\0", "utf8");
  }
  return `sha256:${hash.digest("hex")}`;
}

async function dependencyPackageRoots() {
  const nodeModules = path.join(root, "node_modules");
  const queue = [
    "acorn",
    "ajv",
    "amaro",
    "ignore",
    "typescript",
    "typebox",
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-tui",
  ].map(name => ({ name, from: root, optional: false }));
  const selected = new Set();
  while (queue.length > 0) {
    const request = queue.shift();
    const packageJson = await resolvePackageJson(
      request.name,
      request.from,
    );
    if (!packageJson) {
      if (request.optional) continue;
      throw new Error(
        `Runtime dependency ${request.name} is not installed`,
      );
    }
    const packageRoot = path.dirname(packageJson);
    if (selected.has(packageRoot)) continue;
    selected.add(packageRoot);
    const manifest = JSON.parse(
      await fs.promises.readFile(packageJson, "utf8"),
    );
    for (const name of Object.keys(manifest.dependencies ?? {}).sort()) {
      queue.push({ name, from: packageRoot, optional: false });
    }
    for (const name of Object.keys(
      manifest.optionalDependencies ?? {},
    ).sort()) {
      queue.push({ name, from: packageRoot, optional: true });
    }
    for (const name of Object.keys(manifest.peerDependencies ?? {}).sort()) {
      queue.push({
        name,
        from: packageRoot,
        optional: manifest.peerDependenciesMeta?.[name]?.optional === true,
      });
    }
  }
  const roots = [...selected].filter(candidate =>
    ![...selected].some(parent =>
      parent !== candidate
      && candidate.startsWith(`${parent}${path.sep}`)
    )
  ).map(directory => path.relative(nodeModules, directory)).sort();
  if (
    roots.length < 1
    || roots.some(value =>
      value.startsWith("..")
      || path.isAbsolute(value)
      || value.includes("\\"))
  ) {
    throw new Error("Runtime dependency package roots are invalid");
  }
  return roots;
}

async function resolvePackageJson(name, from) {
  let current = from;
  while (true) {
    const candidate = path.join(
      current,
      "node_modules",
      ...name.split("/"),
      "package.json",
    );
    try {
      const status = await fs.promises.lstat(candidate);
      if (status.isFile() && !status.isSymbolicLink()) return candidate;
      throw new Error(`Runtime dependency package is unsafe: ${candidate}`);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

async function releaseFiles(directory) {
  const result = [];
  for (const file of (await files(directory)).sort((left, right) =>
    path.relative(directory, left).localeCompare(
      path.relative(directory, right),
    ))) {
    const status = await fs.promises.lstat(file);
    result.push({
      path: path.relative(directory, file),
      sha256: await sha256File(file),
      mode: status.mode & 0o777,
      bytes: status.size,
    });
  }
  return result;
}

function stableHash(value) {
  return `sha256:${crypto.createHash("sha256")
    .update(stableJson(value))
    .digest("hex")}`;
}

function stableJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key =>
      `${JSON.stringify(key)}:${stableJson(value[key])}`
    ).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function files(directory) {
  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  const result = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const child = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await files(child));
    else if (entry.isFile()) result.push(child);
  }
  return result;
}

async function emitTypeScript(sourcePath, targetPath, version) {
  const source = await fs.promises.readFile(sourcePath, "utf8");
  const emitted = ts.transpileModule(source, {
    fileName: sourcePath,
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      verbatimModuleSyntax: true,
    },
  });
  const errors = (emitted.diagnostics ?? []).filter(diagnostic =>
    diagnostic.category === ts.DiagnosticCategory.Error);
  if (errors.length) {
    throw new Error(ts.formatDiagnostics(errors, {
      getCanonicalFileName: fileName => fileName,
      getCurrentDirectory: () => root,
      getNewLine: () => "\n",
    }));
  }
  await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.promises.writeFile(
    targetPath,
    versionRelativeModuleSpecifiers(emitted.outputText, version),
    "utf8",
  );
}

async function copy(sourcePath, targetPath) {
  await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.promises.copyFile(sourcePath, targetPath);
}

async function copyJavaScript(sourcePath, targetPath, version) {
  const source = await fs.promises.readFile(sourcePath, "utf8");
  await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.promises.writeFile(
    targetPath,
    versionRelativeModuleSpecifiers(source, version),
    "utf8",
  );
}

function versionRelativeModuleSpecifiers(source, version) {
  const suffix = `?v=${version}`;
  return source
    .replace(
      /(\bfrom\s+["'])(\.\.?\/[^"'?#\n]+\.js)(["'])/gu,
      `$1$2${suffix}$3`,
    )
    .replace(
      /(\bimport\s+["'])(\.\.?\/[^"'?#\n]+\.js)(["'])/gu,
      `$1$2${suffix}$3`,
    )
    .replace(
      /(\bimport\s*\(\s*["'])(\.\.?\/[^"'?#\n]+\.js)(["'])/gu,
      `$1$2${suffix}$3`,
    );
}
