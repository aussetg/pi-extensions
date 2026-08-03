import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceRoot = path.join(root, "src");
const output = path.join(root, "dist");
const temporary = path.join(root, `.dist-${process.pid}`);
const runtimeVersion = crypto.randomBytes(16).toString("hex");

await fs.promises.rm(temporary, { recursive: true, force: true });
await fs.promises.mkdir(temporary, { recursive: true });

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
  const helperSource = path.join(
    root,
    "native",
    "workflow-btrfs-helper.c",
  );
  const helper = path.join(
    temporary,
    "native",
    "workflow-btrfs-helper",
  );
  await compileNativeProgram(helperSource, helper);
  await fs.promises.writeFile(
    path.join(temporary, "native", "btrfs-helper.json"),
    `${JSON.stringify({
      format: "pi-workflow-btrfs-native-helper",
      sourceSha256: await sha256File(helperSource),
      helper: "workflow-btrfs-helper",
      helperSha256: await sha256File(helper),
      maximumFileBytes: 512 * 1024 * 1024,
      maximumXattrsPerObject: 64,
      maximumXattrBytesPerObject: 256 * 1024,
      bootstrap: {
        maximumEntries: 100_000,
        maximumAggregateBytes: 4 * 1024 * 1024 * 1024,
        maximumDepth: 128,
        maximumGitPointerBytes: 8 * 1024,
        sourceKinds: ["directory", "regular-file", "symbolic-link"],
        destinationInodes: "fresh-read-write-copy",
        finalState: "read-only-subvolume",
      },
    }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  const sendBroker = path.join(
    temporary,
    "native",
    "workflow-btrfs-send-broker",
  );
  const deleteBroker = path.join(
    temporary,
    "native",
    "workflow-btrfs-delete-broker",
  );
  await compileNativeProgram(
    path.join(root, "native", "workflow-btrfs-send-broker.c"),
    sendBroker,
  );
  await compileNativeProgram(
    path.join(root, "native", "workflow-btrfs-delete-broker.c"),
    deleteBroker,
  );
  await fs.promises.writeFile(
    path.join(temporary, "native", "proposal-native-brokers.json"),
    `${JSON.stringify({
      format: "pi-workflow-proposal-native-brokers-v1",
      brokers: [
        {
          operation: "send-no-data",
          file: "workflow-btrfs-send-broker",
          sha256: await sha256File(sendBroker),
          inheritedDescriptors: ["source", "target", "output"],
          requiresEffectiveUid: 0,
        },
        {
          operation: "delete-subvolume",
          file: "workflow-btrfs-delete-broker",
          sha256: await sha256File(deleteBroker),
          inheritedDescriptors: ["parent"],
          requiresEffectiveUid: 0,
        },
      ],
    }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  const collectorSource = path.join(
    root,
    "native",
    "workflow-proposal-collector.c",
  );
  const collector = path.join(
    temporary,
    "native",
    "workflow-proposal-collector",
  );
  const inventoryRunnerSource = path.join(
    root,
    "native",
    "workflow-proposal-inventory-runner.c",
  );
  const inventoryRunner = path.join(
    temporary,
    "native",
    "workflow-proposal-inventory-runner",
  );
  await compileNativeProgram(collectorSource, collector, ["-lcrypto"]);
  await compileNativeProgram(
    inventoryRunnerSource,
    inventoryRunner,
    ["-lsystemd"],
  );
  const parserEntry = path.join(
    temporary,
    "src",
    "agents",
    "proposal-inventory-parser-entry.js",
  );
  await fs.promises.writeFile(
    path.join(temporary, "native", "proposal-inventory.json"),
    `${JSON.stringify({
      format: "pi-workflow-proposal-inventory-native",
      formatVersion: 1,
      collectorMechanism: "direct-systemd-dedicated-uid",
      productionAdmission: false,
      storage: { uid: 1000, gid: 1000 },
      collectorIdentity: {
        uid: 2000,
        gid: 2000,
        supplementaryGroups: "primary-only",
        capabilities: "all-five-empty",
        noNewPrivileges: true,
      },
      runner: {
        sourceSha256: await sha256File(inventoryRunnerSource),
        file: "workflow-proposal-inventory-runner",
        sha256: await sha256File(inventoryRunner),
        manager: "system",
      },
      collector: {
        sourceSha256: await sha256File(collectorSource),
        file: "workflow-proposal-collector",
        sha256: await sha256File(collector),
      },
      broker: {
        sourceSha256: await sha256File(path.join(
          root,
          "native",
          "workflow-btrfs-send-broker.c",
        )),
        commonSourceSha256: await sha256File(path.join(
          root,
          "native",
          "workflow-btrfs-broker-common.h",
        )),
        file: "workflow-btrfs-send-broker",
        sha256: await sha256File(sendBroker),
        operation: "send-no-data-pipe",
        flags: 9,
        protocolVersion: 1,
      },
      parser: {
        mechanism: "reviewed-systemd-setpriv-bootstrap",
        manager: "system",
        uid: 1000,
        gid: 1000,
        supplementaryGroups: "empty",
        entry: "../src/agents/proposal-inventory-parser-entry.js",
        entrySha256: await sha256File(parserEntry),
        stateReader: "workflow-btrfs-helper",
        stateReaderSha256: await sha256File(helper),
        setpriv: "/usr/bin/setpriv",
        setprivSha256: await sha256File("/usr/bin/setpriv"),
      },
      bounds: {
        pipeCapacityBytes: 1024 * 1024,
        maximumStreamBytes: 256 * 1024 * 1024,
        deadlineMilliseconds: 120000,
      },
    }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  const publisherSource = path.join(
    root,
    "native",
    "workflow-proposal-publisher.c",
  );
  const publisher = path.join(
    temporary,
    "native",
    "workflow-proposal-publisher",
  );
  const publisherRunnerSource = path.join(
    root,
    "native",
    "workflow-proposal-publisher-runner.c",
  );
  const publisherRunner = path.join(
    temporary,
    "native",
    "workflow-proposal-publisher-runner",
  );
  await compileNativeProgram(publisherSource, publisher, ["-static-pie"]);
  await compileNativeProgram(
    publisherRunnerSource,
    publisherRunner,
    ["-lsystemd"],
  );
  const idmapSource = path.join(
    root,
    "native",
    "workflow-idmap-mount.c",
  );
  const idmapHelper = path.join(
    temporary,
    "native",
    "workflow-idmap-mount",
  );
  await compileNativeProgram(idmapSource, idmapHelper);
  const writerLauncherSource = path.join(
    root,
    "native",
    "workflow-writer-launcher.c",
  );
  const writerLauncher = path.join(
    temporary,
    "native",
    "workflow-writer-launcher",
  );
  await compileNativeProgram(
    writerLauncherSource,
    writerLauncher,
    ["-lsystemd"],
  );
  const writerSupervisor = path.join(
    temporary,
    "src",
    "agents",
    "writer-supervisor-entry.js",
  );
  await fs.promises.writeFile(
    path.join(temporary, "native", "proposal-writer.json"),
    `${JSON.stringify({
      format: "pi-workflow-proposal-writer-native",
      productionAdmission: false,
      writer: {
        uid: 2000,
        gid: 2000,
        supplementaryGroups: "primary-only",
      },
      storage: { uid: 1000, gid: 1000 },
      idmap: {
        sourceSha256: await sha256File(idmapSource),
        file: "workflow-idmap-mount",
        sha256: await sha256File(idmapHelper),
        writer: "1000:2000:1-read-write",
        provider: "1000:1000:1-read-only",
      },
      launcher: {
        sourceSha256: await sha256File(writerLauncherSource),
        file: "workflow-writer-launcher",
        sha256: await sha256File(writerLauncher),
        manager: "system",
        control: "anonymous-stdin-stdout-pipes",
      },
      supervisor: {
        file: "../src/agents/writer-supervisor-entry.js",
        sha256: await sha256File(writerSupervisor),
        nodeFlags: ["--jitless", "--no-expose-wasm"],
      },
    }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  const projectionPolicyModule = await import(pathToFileURL(path.join(
    temporary,
    "src",
    "proposals",
    "projection-policy.js",
  )).href);
  await fs.promises.writeFile(
    path.join(temporary, "native", "proposal-projection.json"),
    `${JSON.stringify({
      format: "pi-workflow-proposal-projection-native",
      formatVersion: 1,
      projectionPolicyHash:
        projectionPolicyModule.PROPOSAL_PROJECTION_POLICY_HASH,
      productionAdmission: false,
      identity: {
        uid: 2000,
        gid: 2000,
        supplementaryGroups: "primary-only",
        capabilities: "all-five-empty",
        noNewPrivileges: true,
      },
      views: {
        helper: "workflow-idmap-mount",
        helperSourceSha256: await sha256File(idmapSource),
        helperSha256: await sha256File(idmapHelper),
        proposal: "storage-1000-to-publisher-2000-read-only",
        candidate: "storage-1000-to-publisher-2000-read-write",
      },
      runner: {
        sourceSha256: await sha256File(publisherRunnerSource),
        file: "workflow-proposal-publisher-runner",
        sha256: await sha256File(publisherRunner),
        manager: "system",
        proposalMount: "/proposal",
        candidateMount: "/candidate",
      },
      publisher: {
        sourceSha256: await sha256File(publisherSource),
        file: "workflow-proposal-publisher",
        sha256: await sha256File(publisher),
        protocol: "canonical-fd-plan-v1",
        linkage: "static-pie",
        rootFilesystem: "empty-private-root",
        lookup: [
          "RESOLVE_BENEATH",
          "RESOLVE_NO_XDEV",
          "RESOLVE_NO_MAGICLINKS",
          "RESOLVE_NO_SYMLINKS",
        ],
        regularFileCopy: "read-write-fresh-inode",
        reflinks: false,
      },
      limits: {
        entries: 10_000,
        planBytes: 16 * 1024 * 1024,
        nativeReceiptBytes: 32 * 1024 * 1024,
        fileBytes: 512 * 1024 * 1024,
        aggregateBytes: 4 * 1024 * 1024 * 1024,
        symlinkBytes: 4_096,
        runtimeMilliseconds: 120_000,
      },
    }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  await fs.promises.writeFile(
    path.join(temporary, "runtime.json"),
    `${JSON.stringify({ version: runtimeVersion })}\n`,
    "utf8",
  );

  await fs.promises.rm(output, { recursive: true, force: true });
  await fs.promises.rename(temporary, output);
} catch (error) {
  await fs.promises.rm(temporary, { recursive: true, force: true });
  throw error;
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

async function sha256File(file) {
  const hash = crypto.createHash("sha256");
  hash.update(await fs.promises.readFile(file));
  return `sha256:${hash.digest("hex")}`;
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
