import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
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
  await compileNativeProgram(
    path.join(root, "native", "workflow-btrfs-helper.c"),
    path.join(temporary, "native", "workflow-btrfs-helper"),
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
    path.join(temporary, "native", "privileged-brokers.json"),
    `${JSON.stringify({
      format: "pi-workflow-btrfs-privileged-brokers-v1",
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

async function compileNativeProgram(sourcePath, targetPath) {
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
