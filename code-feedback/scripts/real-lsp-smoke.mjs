#!/usr/bin/env node
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createLspService } from "../src/lsp/service.ts";
import { resolveLanguageServers } from "../src/lsp/servers.ts";

const smokeCases = [
  {
    id: "typescript",
    file: "probe.ts",
    content: "export const answer: number = 42;\n",
    files: {
      "package.json": "{\"type\":\"module\"}\n",
      "tsconfig.json": "{\"compilerOptions\":{\"strict\":true,\"noEmit\":true}}\n",
    },
  },
  {
    id: "python",
    file: "probe.py",
    content: "answer: int = 42\n",
    files: { "pyproject.toml": "[project]\nname = \"code-feedback-smoke\"\nversion = \"0.0.0\"\n" },
  },
  {
    id: "python-ruff",
    file: "probe.py",
    content: "import os\n",
    files: { "pyproject.toml": "[project]\nname = \"code-feedback-smoke\"\nversion = \"0.0.0\"\n" },
  },
  {
    id: "clangd",
    file: "probe.c",
    content: "int answer = 42;\n",
    files: { "compile_flags.txt": "-std=c17\n" },
  },
  {
    id: "haskell",
    file: "Smoke.hs",
    content: "module Smoke where\nanswer :: Int\nanswer = 42\n",
    files: {},
  },
  {
    id: "luau",
    file: "probe.luau",
    content: "local answer: number = 42\nreturn answer\n",
    files: { ".luaurc": "{\"languageMode\":\"strict\"}\n" },
  },
  {
    id: "slang",
    file: "probe.slang",
    content: "float answer() { return 42.0; }\n",
    files: {},
  },
  {
    id: "rust",
    file: "src/lib.rs",
    content: "#![warn(clippy::needless_bool)]\npub fn identity(value: bool) -> bool {\n    if value { true } else { false }\n}\n",
    files: { "Cargo.toml": "[package]\nname = \"code-feedback-smoke\"\nversion = \"0.0.0\"\nedition = \"2024\"\n" },
  },
];

const options = parseArgs(process.argv.slice(2));
const selected = options.servers.length === 0
  ? smokeCases
  : smokeCases.filter((entry) => options.servers.includes(entry.id));
const unknown = options.servers.filter((id) => !smokeCases.some((entry) => entry.id === id));
if (unknown.length > 0) throw new Error(`Unknown smoke server id${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`);

const results = [];
for (const entry of selected) results.push(await runSmokeCase(entry));

const failures = results.filter((result) => result.status === "failed");
if (options.json) {
  console.log(JSON.stringify({ pass: failures.length === 0, results }, null, 2));
} else {
  for (const result of results) {
    const duration = result.durationMs === undefined ? "" : ` (${result.durationMs.toFixed(1)} ms)`;
    console.log(`${result.status === "passed" ? "PASS" : result.status === "skipped" ? "SKIP" : "FAIL"} ${result.id}: ${result.detail}${duration}`);
  }
}
if (failures.length > 0) process.exitCode = 1;

async function runSmokeCase(entry) {
  const root = await mkdtemp(path.join(os.tmpdir(), `pi-code-feedback-smoke-${entry.id}-`));
  const filePath = path.join(root, entry.file);
  await writeFixture(root, entry);

  const route = resolveLanguageServers(filePath, { projectRoot: root, server: entry.id })[0];
  if (!route?.available) {
    await rm(root, { recursive: true, force: true });
    return { id: entry.id, status: "skipped", detail: route?.unavailableReason ?? "route is unavailable" };
  }

  const service = createLspService({
    projectRoot: root,
    idleTimeoutMs: 0,
    maxActiveClients: 1,
    initializationConcurrency: 1,
  });
  const startedAt = performance.now();
  try {
    const capabilities = await service.capabilities(filePath, AbortSignal.timeout(20_000), entry.id);
    if (!isRecord(capabilities)) throw new Error("initialize returned no capability object");

    let probe = "initialize";
    if (entry.id === "typescript") {
      const scan = await service.diagnosticsForWorkspace(".", {
        limit: 100,
        timeoutMs: 10_000,
        settleMs: 100,
        server: entry.id,
        signal: AbortSignal.timeout(20_000),
      });
      if (!scan.summary.complete || scan.summary.freshFiles !== scan.summary.selectedFiles) {
        throw new Error(`workspace diagnostics were incomplete (${scan.summary.freshFiles}/${scan.summary.selectedFiles} fresh)`);
      }
      if (scan.summary.pushBatchFiles + scan.summary.documentPullFiles + scan.summary.workspacePullFiles < scan.summary.selectedFiles) {
        throw new Error("workspace diagnostics did not report a protocol for every selected TypeScript file");
      }
      if (service.getStatus().clients.some((client) => client.openDocuments !== 0)) {
        throw new Error("workspace diagnostics retained transient TypeScript documents");
      }
      probe = `workspace diagnostics (${scan.summary.freshFiles} files, ${scan.summary.durationMs} ms)`;
    } else if (entry.id === "rust") {
      const before = await service.diagnosticsForFileDetailed(filePath, entry.content, {
        timeoutMs: 10_000,
        settleMs: 100,
        server: entry.id,
      });
      assertClippyDiagnostic(before, true);

      const fixed = "pub fn identity(value: bool) -> bool {\n    value\n}\n";
      await writeFile(filePath, fixed, "utf8");
      const after = await service.diagnosticsForFileDetailed(filePath, fixed, {
        timeoutMs: 10_000,
        settleMs: 100,
        server: entry.id,
      });
      assertClippyDiagnostic(after, false);
      // The check must not share target/ (and its lock) with the agent's cargo commands.
      if (!existsSync(path.join(root, "target", "rust-analyzer", "debug")) || existsSync(path.join(root, "target", "debug"))) {
        throw new Error("rust-analyzer checked outside target/rust-analyzer");
      }
      probe = "completed refresh includes Clippy diagnostics and clears them after a fix";
    } else if (capabilities.documentSymbolProvider) {
      const symbols = await service.documentSymbols(filePath, AbortSignal.timeout(20_000), entry.id);
      if (!Array.isArray(symbols)) throw new Error("document symbols returned a non-array response");
      probe = `document symbols (${symbols.length})`;
    } else if (capabilities.diagnosticProvider) {
      const diagnostics = await service.diagnosticsForFileDetailed(filePath, entry.content, {
        timeoutMs: 10_000,
        settleMs: 0,
        snapshotScope: "file",
        server: entry.id,
        signal: AbortSignal.timeout(20_000),
      });
      if (!diagnostics?.fresh) throw new Error("document diagnostics were not authoritative");
      probe = "authoritative document diagnostics";
    }

    return { id: entry.id, status: "passed", detail: probe, durationMs: performance.now() - startedAt };
  } catch (error) {
    return {
      id: entry.id,
      status: "failed",
      detail: error instanceof Error ? error.message : String(error),
      durationMs: performance.now() - startedAt,
    };
  } finally {
    await service.shutdownAll();
    await rm(root, { recursive: true, force: true });
  }
}

function assertClippyDiagnostic(refresh, expected) {
  if (!refresh?.fresh) throw new Error("Rust diagnostic refresh did not complete its check");
  const diagnostics = [...refresh.snapshot.byUri.values()].flat();
  const found = diagnostics.some((entry) => entry.source === "clippy" && entry.code === "needless_bool");
  if (found !== expected) throw new Error(`Completed refresh did not ${expected ? "include" : "clear"} the Clippy diagnostic`);
}

async function writeFixture(root, entry) {
  const allFiles = { ...entry.files, [entry.file]: entry.content };
  if (entry.id === "typescript") {
    for (let index = 0; index < 20; index += 1) {
      allFiles[`src/probe-${String(index).padStart(2, "0")}.ts`] = `export const value${index}: number = ${index};\n`;
    }
  }
  for (const [relativePath, content] of Object.entries(allFiles)) {
    const filePath = path.join(root, relativePath);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, content, "utf8");
  }
}

function parseArgs(argv) {
  const parsed = { json: false, servers: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--json") parsed.json = true;
    else if (argument === "--server") parsed.servers.push(...splitIds(argv[++index] ?? ""));
    else if (argument.startsWith("--server=")) parsed.servers.push(...splitIds(argument.slice("--server=".length)));
    else throw new Error(`Unknown argument: ${argument}`);
  }
  return parsed;
}

function splitIds(value) {
  return value.split(",").map((entry) => entry.trim()).filter(Boolean);
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
