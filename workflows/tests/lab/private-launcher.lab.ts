import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { expect, test } from "vitest";
import { workflowPrivilegedLauncherMain, launchWorkflowPrivilegedProposalCoordinator } from "../../src/runtime/privileged-launcher.js";
import { inspectPrivilegedCoordinatorSystemUnit } from "../../src/runtime/privileged-launch-client.js";
import { proposalCoordinatorUnitName } from "../../src/runtime/coordinator-identity.js";
import { stableHash } from "../../src/utils/hashes.js";

test.each(["complete", "bash-spill", "oauth-codex", "receiptless", "goal", "execute-plan", "research", "commands", "package-audit",
  "delivery-execution", "delivery-written", "delivery-linked", "delivery-synced", "commands-cancel", "commands-owner-kill",
  "recovery-prepared", "recovery-accepted", "recovery-apply-intent", "recovery-rename", "recovery-path",
  "recovery-application", "recovery-retire-intent", "recovery-retire-sealed", "recovery-retire-complete",
  "recovery-retirement", "recovery-scratch-intent", "recovery-scratch-sealed", "recovery-scratch-complete",
  "recovery-semantic", "readonly-semantic", "readonly-scratch-intent", "readonly-scratch-sealed",
  "recovery-history", "recovery-type", "recovery-conflict", "recovery-stage", "recovery-service",
  "optimization", "optimization-outside-paths", "optimization-evaluator-drift", "optimization-final-allowed-drift", "optimization-final-outside-drift",
  "optimization-cancel-sample", "optimization-cancel-rollback", "optimization-wrong-parser",
  "sequential", "writer", "writer-worklist", "resources", "structure",
  "structure-collect", "structure-fail-fast", "scoped", "scoped-collect", "scoped-caught-fail-fast",
  "setup-error", "cancel-sdk", "owner-kill", "cancel-finalizer", "cancel-continuation",
  "cancel-second-sdk", "cancel-second-finalizer", "wrong-second-issuance", "wrong-second-evidence",
  "cancel-research", "research-host-kill",
  "writer-cancel", "writer-owner-kill", "writer-cancel-finalizer", "writer-quota-drift",
  "writer-worklist-cancel", "writer-worklist-finalizer",
  "proposal-large", "proposal-topology", "proposal-cancel", "proposal-quota-drift", "proposal-publisher-cancel",
  "verification-failure", "verification-cancel",
  "settlement-conflict", "settlement-cancel", "settlement-apply-cancel", "settlement-retire-cancel",
  "structure-cancel-sdk", "structure-cancel-finalizer", "structure-evidence-drift",
  "scoped-cancel", "scoped-owner-kill", "scoped-control-kill", "scoped-quota-drift",
  "service-complete", "service-owner-kill", "service-stop",
])("private scoped lifecycle: %s", async mode => {
  const runtime = process.env.PI_PRIVATE_RELEASE!, source = process.env.PI_SEMANTIC_RUNTIME!;
  const root = path.join(process.env.PI_SEMANTIC_LAB_ROOT!, mode);
  await fs.promises.mkdir(root, { mode: 0o755 });
  const runId = `flow_${crypto.randomBytes(16).toString("hex")}`;
  const home = path.join(root, "home"), bindingRoot = path.join(root, "bindings");
  const command = (program: string, args: string[], input?: Buffer) => {
    const result = spawnSync(program, args, { input, encoding: "utf8", timeout: 30_000 });
    if (result.status !== 0) throw new Error(`${program}: ${result.status}: ${result.stderr}`);
    return result.stdout;
  };
  command("/usr/bin/btrfs", ["subvolume", "create", home]);
  await fs.promises.chown(home, 1000, 1000);
  await fs.promises.chmod(home, 0o700);
  await fs.promises.mkdir(path.join(home, "project/src/nested"), { recursive: true, mode: 0o700 });
  for (const name of ["project", "project/src", "project/src/nested"]) await fs.promises.chown(path.join(home, name), 1000, 1000);
  const value = `sample_${crypto.randomBytes(4).toString("hex")} = ${crypto.randomInt(100000, 1000000)}`;
  const project = path.join(home, "project/src/nested/index.js");
  const originalProject = `export const ${value};\n`;
  await fs.promises.writeFile(project, originalProject, { mode: 0o600 });
  await fs.promises.chown(project, 1000, 1000);
  if (mode === "writer") {
    // The shape of a real project: Git with ignored paths, a dependency tree
    // verification needs, a hardlinked source and an unreadable root file.
    const tree = path.join(home, "project");
    await fs.promises.writeFile(path.join(tree, ".gitignore"), "node_modules/\n.agent/\n", { mode: 0o644 });
    await fs.promises.mkdir(path.join(tree, "node_modules/dep"), { recursive: true });
    await fs.promises.writeFile(path.join(tree, "node_modules/dep/index.js"), "export default 1;\n");
    await fs.promises.writeFile(path.join(tree, "src/shared.js"), "shared\n", { mode: 0o644 });
    await fs.promises.link(path.join(tree, "src/shared.js"), path.join(tree, "src/shared-link.js"));
    command("/usr/bin/chown", ["-R", "1000:1000", tree]);
    await fs.promises.mkdir(path.join(tree, ".agent"));
    await fs.promises.writeFile(path.join(tree, ".agent/secret"), "root only\n", { mode: 0o600 });
    command("/usr/bin/setpriv", ["--reuid=1000", "--regid=1000", "--clear-groups", "/usr/bin/env", "-i",
      "HOME=/nonexistent", "PATH=/usr/bin", "/usr/bin/git", "-C", tree, "init", "-q"]);
  }
  const ordinary = (entry: string, args: string[]) => command("/usr/bin/setpriv", [
    "--reuid=1000", "--regid=1000", "--clear-groups", "--no-new-privs",
    "--bounding-set=-all", "--inh-caps=-all", "--ambient-caps=-all",
    "/usr/bin/node", path.join(source, "test-native/tests/lab", entry), ...args,
  ]);
  const optimization = mode.startsWith("optimization"), commandMode = mode.startsWith("commands");
  const optimizationFinalDrift = ["optimization-final-allowed-drift", "optimization-final-outside-drift"].includes(mode);
  const builtin = ["goal", "execute-plan", "research"].includes(mode);
  const delivery = mode.startsWith("delivery-");
  const recovery = mode.startsWith("recovery-") || mode.startsWith("readonly-");
  const scoped = mode.startsWith("scoped"), writer = delivery || mode.startsWith("recovery-") || ["goal", "execute-plan"].includes(mode) || optimization || mode.startsWith("writer") || mode.startsWith("proposal-") || mode.startsWith("verification-") || mode.startsWith("settlement-") || scoped;
  const resources = ["resources", "cancel-research", "research-host-kill"].includes(mode);
  const completes = delivery || recovery || ["complete", "bash-spill", "oauth-codex", "goal", "execute-plan", "research", "commands", "package-audit", "optimization", "optimization-outside-paths", "optimization-evaluator-drift", "service-complete", "sequential", "writer", "writer-worklist", "proposal-large", "proposal-topology", "resources",
    "structure", "structure-collect", "scoped", "scoped-collect", "scoped-caught-fail-fast", "verification-failure", "settlement-conflict"].includes(mode);
  const recoveryConflict = ["recovery-conflict", "recovery-stage"].includes(mode);
  const applied = writer && completes && !["verification-failure", "settlement-conflict", "proposal-topology"].includes(mode) && !recoveryConflict;
  const failed = mode === "structure-fail-fast" || mode === "receiptless";
  const interrupted = !completes && !failed;
  const fixture = builtin || mode === "package-audit" || mode === "oauth-codex" ? mode : optimization ? "optimization" : commandMode ? "commands" : resources ? "resources"
    : scoped ? completes ? mode : "scoped"
    : mode.startsWith("writer-worklist") ? "writer-worklist"
    : writer ? "writer"
    : mode.startsWith("structure") ? ["structure-collect", "structure-fail-fast"].includes(mode) ? mode : "structure"
    : ["sequential", "cancel-second-sdk", "cancel-second-finalizer", "wrong-second-issuance", "wrong-second-evidence"].includes(mode) ? "sequential"
    : undefined;
  const providerMode = mode === "oauth-codex" ? "codex" : builtin || mode === "bash-spill" || mode === "receiptless" || mode === "package-audit" || ["optimization-outside-paths", "optimization-evaluator-drift"].includes(mode) ? mode : optimization ? "optimization" : scoped ? "scoped" : writer ? "writer" : resources ? "resources"
    : fixture === "structure" ? "structure" : "simple";
  const provider = spawn("/usr/bin/setpriv", [
    "--reuid=1000", "--regid=1000", "--clear-groups", "--no-new-privs",
    "--bounding-set=-all", "--inh-caps=-all", "--ambient-caps=-all",
    "/usr/bin/node", path.join(source, "test-native/tests/lab/private-launch-provider.js"),
    providerMode, path.join(home, "http-requests.jsonl"),
    mode === "scoped-collect" ? "collect" : mode === "scoped-caught-fail-fast" ? "caught-fail-fast"
      : mode === "proposal-large" ? "large-proposal" : mode === "proposal-topology" ? "topology"
        : mode === "recovery-type" ? "recovery-type" : "",
  ], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: "/usr/bin", PI_OFFLINE: "1" } });
  const providerExit = new Promise(resolve => provider.once("close", resolve));
  provider.stdin.on("error", () => {});
  let monitor: NodeJS.Timeout | undefined;
  try {
    const port = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Fixture HTTP startup timeout")), 5000);
      provider.once("error", error => { clearTimeout(timer); reject(error); });
      provider.stdout.once("data", bytes => {
        clearTimeout(timer);
        if (/^\d+$/u.test(String(bytes).trim())) resolve(String(bytes).trim());
        else reject(new Error("Invalid fixture HTTP port"));
      });
    });
    ordinary("private-launch-materialize.js", [home, runId, port, ...(fixture ? [fixture, mode] : [])]);
    // Real projects commonly use 0755; private 0700 fixtures hid the native
    // launcher's accidental application of storage-directory policy to Q/W.
    const projectMode = process.env.PI_PRIVATE_PROJECT_MODE ?? "0755";
    if (!["0700", "0750", "0755", "0555", "0777"].includes(projectMode)) throw new Error("Unknown lab project mode");
    await fs.promises.chmod(path.join(home, "project"), Number.parseInt(projectMode, 8));
    await fs.promises.mkdir(bindingRoot, { mode: 0o711 });
    const agentDir = path.join(home, "agent"), runRoot = path.join(agentDir, "workflow/runs");
    const policy = {
      userHome: home, agentDir, runRoot, bindingRoot, releaseRoot: runtime,
      releaseHash: `sha256:${path.basename(runtime)}`, releaseAttestationPath: process.env.PI_PRIVATE_ATTESTATION!,
      admission: "guest" as const, storageUid: 1000 as const, storageGid: 1000 as const,
    };
    const before = await fs.promises.readFile(path.join(runRoot, runId, "run.sqlite"));
    const base = path.join(bindingRoot, `${runId}.workspace-intake/workspace`);
    const processRoot = path.join(base, "scope-storage");
    let maximumSDKs = 0, sampledFailure: unknown, injection: unknown;
    const cancellation = new AbortController();
    const samples: unknown[] = [];
    const heartbeats = new Map<string, Set<string>>();
    function inject(detail: Record<string, unknown>, action: () => void) {
      if (injection) return;
      injection = { at: Date.now(), mode, ...detail };
      fs.writeFileSync(path.join(root, "injection.json"), JSON.stringify(injection), { flag: "wx", mode: 0o600 });
      action();
    }
    function cancel(detail: Record<string, unknown>) {
      inject(detail, () => cancellation.abort(new Error(`Lab interruption: ${mode}`)));
    }
    function killOwner(name: string) {
      const born = JSON.parse(fs.readFileSync(path.join(processRoot, name, "born.json"), "utf8"));
      const parent = /^PPid:\s+(\d+)$/mu.exec(fs.readFileSync(`/proc/${born.worker}/status`, "utf8"));
      if (!parent) throw new Error("Issued native owner missing");
      const program = path.join(runtime, "native", name.endsWith("-control")
        ? "workflow-private-scoped-control" : name.includes("-command-")
          ? "workflow-private-command-worker" : "workflow-private-scoped-worker");
      inject({ nativeName: name, born, owner: Number(parent[1]), program }, () => {
        command("/usr/bin/python3", ["-c",
          "import os,signal,sys\np=os.pidfd_open(int(sys.argv[1])); assert os.readlink('/proc/'+sys.argv[1]+'/exe')==sys.argv[2]; signal.pidfd_send_signal(p,signal.SIGKILL); os.close(p)",
          parent[1]!, program]);
      });
    }
    monitor = setInterval(() => {
      try {
        if (!fs.existsSync(processRoot)) return;
        if (!injection && mode === "settlement-conflict"
          && fs.existsSync(path.join(processRoot, `${runId}-verification-1/access.json`))) {
          inject({ phase: "live-third-state" }, () => fs.writeFileSync(project, "// user edit\n" + originalProject));
        }
        if (!injection && mode === "settlement-cancel" && fs.existsSync(path.join(base, "final-settlement/accepted.json"))) {
          cancel({ phase: "accepted-before-application" });
        }
        if (!injection && mode === "settlement-apply-cancel"
          && fs.existsSync(path.join(base, "final-settlement/applied-00001.json"))) {
          cancel({ phase: "partial-live-application" });
        }
        if (!injection && mode === "settlement-retire-cancel" && fs.existsSync(path.join(base, "scope-workspaces"))
          && fs.readdirSync(path.join(base, "scope-workspaces")).some(n => {
            if (!n.startsWith("retire-") || !n.endsWith("-complete.json")) return false;
            const intent = JSON.parse(fs.readFileSync(path.join(base, "scope-workspaces", n.replace("-complete.json", "-intent.json")), "utf8"));
            return intent.before.readOnly === false;
          })) {
          cancel({ phase: "partial-retirement-after-seal" });
        }
        if (!injection && mode === "proposal-publisher-cancel"
          && fs.existsSync(path.join(processRoot, `${runId}-final-publisher/intent.json`))) {
          cancel({ phase: "final-publisher" });
        }
        if (!injection && ["proposal-cancel", "proposal-quota-drift"].includes(mode)) {
          const journal = path.join(base, "scope-workspaces");
          const captured = fs.existsSync(journal) && fs.readdirSync(journal)
            .filter(n => /^event-\d+\.json$/u.test(n))
            .map(n => JSON.parse(fs.readFileSync(path.join(journal, n), "utf8")))
            .find(e => e.kind === "proposal-captured");
          if (captured) {
            if (mode === "proposal-cancel") cancel({ phase: "final-root-proposal", captured });
            else inject({ phase: "final-root-proposal", captured }, () => {
              const admitted = JSON.parse(fs.readFileSync(path.join(base, "admitted.json"), "utf8"));
              const id = BigInt(admitted.wQuota.qgroupId);
              command("/usr/bin/btrfs", ["qgroup", "limit", "-e", "1M", `${id >> 48n}/${id & ((1n << 48n) - 1n)}`, base]);
            });
          }
        }
        if (!injection && mode === "verification-cancel"
          && fs.existsSync(path.join(processRoot, `${runId}-verification-1/access.json`))) {
          cancel({ phase: "final-verification" });
        }
        if (!injection && commandMode && mode !== "commands") {
          const name = `${runId}-command-1`;
          if (fs.existsSync(path.join(processRoot, name, "access.json"))) {
            if (mode === "commands-cancel") cancel({ phase: "command" });
            else killOwner(name);
          }
        }
        if (!injection && optimization && interrupted) {
          if (["optimization-final-allowed-drift", "optimization-final-outside-drift"].includes(mode)) {
            const log = path.join(home, "http-requests.jsonl"), event = path.join(processRoot, "experiment-3-complete.json");
            if (fs.existsSync(log) && fs.existsSync(event)) {
              const request = JSON.parse(fs.readFileSync(log, "utf8").trim().split("\n").at(-1)!);
              if (JSON.stringify(request.body.messages).includes("The host has already restored W")
                && JSON.stringify(request.body.messages.at(-1)).includes("optimization-ok")) {
                const current = JSON.parse(fs.readFileSync(event, "utf8")).restoration.current;
                const target = path.join(base, current, "src/nested",
                  mode === "optimization-final-allowed-drift" ? "cost.json" : "outside-after-best.txt");
                inject({ phase: "after-best-before-final-capture", target }, () => {
                  fs.writeFileSync(target, mode === "optimization-final-allowed-drift" ? '{"cost":99}' : "not measured");
                  fs.chownSync(target, 1000, 1000);
                  fs.chmodSync(target, 0o600);
                });
              }
            }
          }
          if (mode === "optimization-cancel-sample"
            && fs.existsSync(path.join(processRoot, `${runId}-measure-1-sample-0/access.json`))) cancel({ phase: "measurement-sample" });
          if (mode === "optimization-wrong-parser"
            && fs.existsSync(path.join(processRoot, `${runId}-measure-1-parser/intent.json`))) {
            const target = path.join(processRoot, `${runId}-measure-1-parser/view/semantic.json`);
            inject({ phase: "measurement-parser", target }, () => fs.appendFileSync(target, " "));
          }
          const journal = path.join(base, "scope-workspaces");
          if (mode === "optimization-cancel-rollback" && fs.existsSync(journal)) {
            for (const file of fs.readdirSync(journal).filter(n => n.endsWith("-intent.json"))) {
              if (JSON.parse(fs.readFileSync(path.join(journal, file), "utf8")).role === "rollback") cancel({ phase: "rollback", file });
            }
          }
        }
        const sdkNames = fs.readdirSync(processRoot).filter(name => name.startsWith(`${runId}-sdk-`));
        const live = [];
        for (const name of sdkNames) {
          const dir = path.join(processRoot, name), intent = path.join(dir, "intent.json");
          if (!fs.existsSync(intent)) continue;
          const issued = JSON.parse(fs.readFileSync(intent, "utf8"));
          const group = issued.cgroup.path;
          let pids: number[];
          try {
            if (!/^populated 1$/mu.test(fs.readFileSync(path.join(group, "cgroup.events"), "utf8"))) continue;
            pids = fs.readFileSync(path.join(group, "cgroup.procs"), "utf8").trim().split(/\s+/u).map(Number).filter(Boolean);
          } catch (error) {
            // The owner can remove a drained group between these observations.
            if (["ENOENT", "ENODEV"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
            throw error;
          }
          const configuration = JSON.parse(fs.readFileSync(path.join(dir, "view/semantic.json"), "utf8"));
          const statuses = pids.flatMap(pid => {
            try { return [{ pid, status: fs.readFileSync(`/proc/${pid}/status`, "utf8") }]; }
            catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
          });
          // Before the native gate, the child is still dropping privilege.
          if (!fs.existsSync(path.join(dir, "access.json"))) continue;
          for (const resident of statuses) {
            expect(resident.status).toMatch(/^Uid:\s+2000\s+2000\s+2000\s+2000$/mu);
            expect(resident.status).toMatch(/^NoNewPrivs:\s+1$/mu);
            for (const cap of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
              expect(resident.status).toMatch(new RegExp(`^${cap}:\\s+0+$`, "mu"));
            }
          }
          const heartbeat = path.join(base, configuration.objectName, "src/nested/heartbeat.txt");
          const pulse = fs.existsSync(heartbeat) ? fs.readFileSync(heartbeat, "utf8") : undefined;
          live.push({ name, group, objectName: configuration.objectName, statuses, pulse });
        }
        maximumSDKs = Math.max(maximumSDKs, live.length);
        if (live.length >= 2) {
          expect(new Set(live.map(entry => entry.objectName)).size).toBe(live.length);
          if (samples.length < 64) samples.push({ at: Date.now(), live });
          if (live.filter(entry => entry.pulse).length >= 2) {
            for (const entry of live) if (entry.pulse) {
              const seen = heartbeats.get(entry.objectName) ?? new Set<string>();
              seen.add(entry.pulse); heartbeats.set(entry.objectName, seen);
            }
          }
        }
        if (!interrupted || injection) return;
        const first = path.join(processRoot, `${runId}-sdk-1`);
        const pending = fs.existsSync(path.join(processRoot, "relay/1.request"));
        const second = sdkNames.find(name => name.endsWith("-sdk-2"));
        if (mode === "setup-error" && fs.existsSync(path.join(first, "view/workspace"))) {
          inject({ phase: "sdk-view" }, () =>
            fs.renameSync(path.join(first, "view/workspace"), path.join(first, "view/workspace-withheld")));
        } else if (mode === "writer-quota-drift" && fs.existsSync(path.join(first, "born.json"))
          && !fs.existsSync(path.join(first, "access.json"))) {
          inject({ phase: "before-write-grant" }, () => {
            const admitted = JSON.parse(fs.readFileSync(path.join(base, "admitted.json"), "utf8"));
            const id = BigInt(admitted.wQuota.qgroupId);
            command("/usr/bin/btrfs", ["qgroup", "limit", "-e", "1M", `${id >> 48n}/${id & ((1n << 48n) - 1n)}`, base]);
          });
        } else if (["cancel-sdk", "owner-kill", "service-owner-kill", "service-stop"].includes(mode) && pending) {
          if (mode === "cancel-sdk") cancel({ phase: "first-inference" });
          else if (mode === "owner-kill") killOwner(`${runId}-sdk-1`);
          else inject({ phase: "service-inference" }, () => command("/usr/bin/systemctl",
            mode === "service-stop" ? ["stop", "--no-block", proposalCoordinatorUnitName(runId)]
              : ["kill", "--kill-whom=main", "--signal=KILL", proposalCoordinatorUnitName(runId)]));
        } else if (["writer-cancel", "writer-owner-kill"].includes(mode) && live.some(entry => entry.pulse)) {
          if (mode === "writer-cancel") cancel({ phase: "active-writer" });
          else killOwner(live.find(entry => entry.pulse)!.name);
        } else if (["cancel-second-sdk", "structure-cancel-sdk", "writer-worklist-cancel"].includes(mode)
          && second && live.some(entry => entry.name === second)) {
          cancel({ phase: "second-sdk", second });
        } else if (mode === "wrong-second-issuance" && second && live.some(entry => entry.name === second)) {
          const file = path.join(processRoot, second, "intent.json");
          inject({ phase: "second-issuance", file }, () => {
            const issuance = JSON.parse(fs.readFileSync(file, "utf8"));
            issuance.cgroup.inode++;
            fs.writeFileSync(file, JSON.stringify(issuance) + "\n");
          });
        } else if (mode === "wrong-second-evidence" && second
          && fs.existsSync(path.join(processRoot, second, "born.json"))) {
          const inputs = path.join(base, "scratch/scope-inputs-2");
          inject({ phase: "self-consistent-false-producer", inputs }, () => {
            const { hash: _hash, ...index } = JSON.parse(fs.readFileSync(path.join(inputs, "index.json"), "utf8"));
            index.inputs[0].operationId = `operation_${"f".repeat(32)}`;
            const hash = stableHash(index);
            fs.writeFileSync(path.join(inputs, "index.json"), JSON.stringify({ ...index, hash }));
            const request = JSON.parse(fs.readFileSync(path.join(inputs, "request.json"), "utf8"));
            request.evidence.inputIndexHash = hash;
            request.evidence.inputs[0].operationId = index.inputs[0].operationId;
            fs.writeFileSync(path.join(inputs, "request.json"), JSON.stringify(request));
          });
        } else if (["cancel-research", "research-host-kill"].includes(mode)
          && fs.existsSync(path.join(base, "host-inference/research/001/request.json"))) {
          if (mode === "cancel-research") cancel({ phase: "host-research-reservation" });
          else inject({ phase: "host-research-reservation" }, () => {
            const group = path.join(process.env.PI_SEMANTIC_CGROUP!, `${runId}-inference`);
            const pids = fs.readFileSync(path.join(group, "cgroup.procs"), "utf8").trim().split(/\s+/u).map(Number);
            expect(pids).toHaveLength(1);
            command("/usr/bin/python3", ["-c",
              "import os,signal,sys\np=os.pidfd_open(int(sys.argv[1])); assert os.readlink('/proc/'+sys.argv[1]+'/exe')=='/usr/bin/node'; signal.pidfd_send_signal(p,signal.SIGKILL); os.close(p)",
              String(pids[0])]);
          });
        } else if (mode === "cancel-continuation" && fs.existsSync(path.join(processRoot, "sdk-1-finalized.json"))) {
          cancel({ phase: "finalized-before-return" });
        } else if (["cancel-finalizer", "cancel-second-finalizer", "writer-cancel-finalizer",
          "structure-cancel-finalizer", "writer-worklist-finalizer"].includes(mode)) {
          const number = ["cancel-second-finalizer", "structure-cancel-finalizer", "writer-worklist-finalizer"].includes(mode) ? 2 : 1;
          const sdk = path.join(processRoot, `${runId}-sdk-${number}`);
          const config = path.join(sdk, "view/semantic.json");
          // Input files precede the atomically published issuance. Existence
          // of semantic.json alone can expose an in-progress write.
          if (fs.existsSync(path.join(sdk, "intent.json"))) {
            const operationId = JSON.parse(fs.readFileSync(config, "utf8")).operationId;
            const evidence = path.join(base, "scratch/execution", runId, "evidence/agents", operationId);
            if (fs.existsSync(path.join(evidence, "checkpoint.json"))
              && !fs.existsSync(path.join(evidence, "boundary.json"))) cancel({ phase: "agent-finalization", number, operationId });
          }
        } else if (mode === "structure-evidence-drift" && second && live.length) {
          const file = path.join(processRoot, "sdk-1-finalized.json");
          if (fs.existsSync(file)) {
            const finalized = JSON.parse(fs.readFileSync(file, "utf8"));
            const target = path.join(base, "scratch/execution", runId, "evidence/agents", finalized.association.operationId, "result.json");
            inject({ phase: "prior-committed-evidence", target }, () => fs.appendFileSync(target, " "));
          }
        } else if (["scoped-cancel", "scoped-owner-kill", "scoped-control-kill", "scoped-quota-drift"].includes(mode)
          && [...heartbeats.values()].filter(values => values.size >= 2).length === 2) {
          if (mode === "scoped-cancel") cancel({ phase: "concurrent-writers" });
          else if (mode === "scoped-control-kill") killOwner(`${runId}-control`);
          else if (mode === "scoped-owner-kill") killOwner(live.find(entry => entry.pulse)!.name);
          else inject({ phase: "concurrent-writer-quota" }, () => {
            const admitted = JSON.parse(fs.readFileSync(path.join(base, "admitted.json"), "utf8"));
            const id = BigInt(admitted.wQuota.qgroupId);
            command("/usr/bin/btrfs", ["qgroup", "limit", "-e", "1M", `${id >> 48n}/${id & ((1n << 48n) - 1n)}`, base]);
          });
        }
      } catch (error) { sampledFailure ??= error; cancellation.abort(error); }
    }, 1);
    let code: number;
    if (mode.startsWith("service-")) {
      const manager = path.join(runtime, "native/workflow-systemd-manager-worker");
      expect(await launchWorkflowPrivilegedProposalCoordinator(runId, {
        policy, systemdManagerPath: manager,
      })).toEqual({ status: "started" });
      const deadline = Date.now() + 90_000;
      const states: unknown[] = [];
      for (;;) {
        const state = await inspectPrivilegedCoordinatorSystemUnit(runId, manager);
        if (states.length < 64) states.push(state);
        if (!["active", "activating", "reloading", "deactivating"].includes(state.activeState)) break;
        if (Date.now() > deadline) throw new Error("Private scoped service did not finish");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      await fs.promises.writeFile(path.join(root, "service-journal.txt"),
        command("/usr/bin/journalctl", ["--no-pager", "-o", "cat", "-u", proposalCoordinatorUnitName(runId)]));
      await fs.promises.writeFile(path.join(root, "service-samples.json"), JSON.stringify(states));
      code = fs.existsSync(path.join(base, "execution-complete.json")) ? 0 : 1;
    } else if (recovery) {
      const policyFile = path.join(root, "recovery-policy.json");
      await fs.promises.writeFile(policyFile, JSON.stringify(policy), { mode: 0o600 });
      const child = path.join(source, "test-native/tests/lab/private-launch-recovery-child.js");
      const launch = (cut: string) => spawnSync("/usr/bin/node",
        [child, policyFile, process.env.PI_SEMANTIC_CGROUP!, cut, runId],
        { encoding: "utf8", timeout: 100_000, env: { PATH: "/usr/bin", LANG: "C.UTF-8", PI_OFFLINE: "1" } });
      const cut = mode === "recovery-history" ? "retirement" : mode === "recovery-type" ? "rename"
        : ["recovery-conflict", "recovery-service"].includes(mode) ? "accepted" : mode.slice(mode.indexOf("-") + 1);
      if (mode === "recovery-type") {
        const target = `${home}/project/src/nested/becomes-directory`;
        fs.writeFileSync(target, "original type\n", { mode: 0o600 }); fs.chownSync(target, 1000, 1000);
      }
      const killed = launch(cut);
      await fs.promises.writeFile(path.join(root, "killed-owner.json"), JSON.stringify(killed), { mode: 0o600 });
      expect(killed.signal, killed.stderr).toBe("SIGKILL"); expect(killed.stdout).toContain(`CUT ${cut}`);
      const requests = await fs.promises.readFile(path.join(home, "http-requests.jsonl"));
      const objects = fs.readdirSync(base).filter(n => n.startsWith("obj_")).sort();
      const processNames = fs.readdirSync(processRoot).sort();
      const originalEvidence = new Map<string, Buffer>();
      if (writer) for (const name of ["recovery.json", "recovery-complete.json", "candidate-complete.json", "verification-complete.json"]) {
        originalEvidence.set(name, fs.readFileSync(`${base}/final-settlement/${name}`));
      }
      const editorBytes = mode === "recovery-application" ? Buffer.concat([fs.readFileSync(project),
        Buffer.from("// user after application\n")]) : undefined;
      if (editorBytes) fs.writeFileSync(project, editorBytes);
      if (mode === "recovery-conflict") fs.writeFileSync(project, "// user edit\n" + originalProject);
      const partialStages = new Map<string, Buffer>();
      if (mode === "recovery-stage") for (const name of fs.readdirSync(`${home}/project/src/nested`)
        .filter(n => n.startsWith(".pi-live-apply-") && n.endsWith(".stage"))) {
        partialStages.set(name, fs.readFileSync(`${home}/project/src/nested/${name}`));
      }
      if (mode === "recovery-accepted") {
        const target = `${base}/final-settlement/recovery.json`, original = fs.readFileSync(target);
        fs.writeFileSync(target, Buffer.concat([original, Buffer.from("\n")]));
        const corrupt = launch("none");
        expect(corrupt.status).toBe(1); expect(corrupt.stderr).toContain("not canonical");
        expect(fs.readFileSync(project, "utf8")).toBe(originalProject);
        expect(fs.readFileSync(`${home}/http-requests.jsonl`)).toEqual(requests);
        fs.writeFileSync(target, original);
        await fs.promises.writeFile(`${root}/corrupt-owner.json`, JSON.stringify(corrupt), { mode: 0o600 });
        const survivor = spawn("/usr/bin/setpriv", ["--reuid=2000", "--regid=2000", "--clear-groups",
          "--no-new-privs", "--bounding-set=-all", "/usr/bin/sleep", "30"], { stdio: "ignore" });
        const stopped = new Promise(resolve => survivor.once("close", resolve));
        try {
          const deadline = Date.now() + 3000;
          while (!/^Uid:\s+2000\s+2000\s+2000\s+2000$/mu.test(fs.readFileSync(`/proc/${survivor.pid}/status`, "utf8"))) {
            if (Date.now() > deadline) throw new Error("Fixture identity did not drop privilege");
            await new Promise(resolve => setTimeout(resolve, 5));
          }
          const blocked = launch("none");
          expect(blocked.status).toBe(1); expect(blocked.stderr).toContain("surviving issued identity");
          expect(fs.readFileSync(project, "utf8")).toBe(originalProject);
          await fs.promises.writeFile(`${root}/survivor-owner.json`, JSON.stringify(blocked), { mode: 0o600 });
        } finally { survivor.kill("SIGKILL"); await stopped; }
      }
      let laterBytes: Buffer | undefined;
      if (mode === "recovery-history") {
        const log = `${home}/later-requests.jsonl`;
        const later = spawn("/usr/bin/setpriv", [
          "--reuid=1000", "--regid=1000", "--clear-groups", "--no-new-privs",
          "--bounding-set=-all", "--inh-caps=-all", "--ambient-caps=-all",
          "/usr/bin/node", `${source}/test-native/tests/lab/private-launch-provider.js`, "writer", log,
        ], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: "/usr/bin", PI_OFFLINE: "1" } });
        const exited = new Promise(resolve => later.once("close", resolve));
        try {
          const port = await new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("Historical fixture provider timeout")), 5000);
            later.once("error", error => { clearTimeout(timer); reject(error); });
            later.stdout.once("data", bytes => { clearTimeout(timer); resolve(String(bytes).trim()); });
          });
          const successor = `flow_${crypto.randomBytes(16).toString("hex")}`;
          ordinary("private-launch-materialize.js", [home, successor, port, "writer", mode]);
          const result = spawnSync("/usr/bin/node", [child, policyFile, process.env.PI_SEMANTIC_CGROUP!, "none", successor],
            { encoding: "utf8", timeout: 100_000, env: { PATH: "/usr/bin", LANG: "C.UTF-8", PI_OFFLINE: "1" } });
          expect(result.status, result.stderr).toBe(0);
          laterBytes = fs.readFileSync(project);
          expect(laterBytes).not.toEqual(fs.readFileSync(`${base}/${JSON.parse(fs.readFileSync(`${base}/final-settlement/candidate-complete.json`, "utf8")).final.objectName}/src/nested/index.js`));
          await fs.promises.writeFile(`${root}/successor.json`, JSON.stringify({ successor, result }), { mode: 0o600 });
        } finally { later.stdin.end(); later.kill("SIGTERM"); await exited; }
      }
      const obstruction = path.join(process.env.PI_SEMANTIC_CGROUP!, `recovery-${runId}`);
      await fs.promises.mkdir(obstruction);
      try { expect(launch("none").stderr).toContain("still has issued process groups"); }
      finally { await fs.promises.rmdir(obstruction); }
      if (mode === "recovery-service") {
        await fs.promises.rename(`${runRoot}/${runId}/source.flow.ts`, `${runRoot}/${runId}/retained-source.flow.ts`);
        const manager = `${runtime}/native/workflow-systemd-manager-worker`;
        expect(await launchWorkflowPrivilegedProposalCoordinator(runId, { policy, systemdManagerPath: manager }))
          .toEqual({ status: "started" });
        const deadline = Date.now() + 100_000;
        const states = [];
        for (;;) {
          const state = await inspectPrivilegedCoordinatorSystemUnit(runId, manager);
          if (states.length < 64) states.push(state);
          if (!["active", "activating", "reloading", "deactivating"].includes(state.activeState)) break;
          if (Date.now() > deadline) throw new Error("Pending-acceptance service recovery timed out");
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        await fs.promises.writeFile(`${root}/recovery-service.json`, JSON.stringify(states), { mode: 0o600 });
        expect(fs.existsSync(`/sys/fs/cgroup/system.slice/${proposalCoordinatorUnitName(runId)}`)).toBe(false);
        expect(fs.existsSync(`${runRoot}/${runId}/source.flow.ts`)).toBe(false);
        expect(JSON.parse(fs.readFileSync(`${bindingRoot}/${runId}.presentation/terminal.json`, "utf8")).outcome.status).toBe("completed");
        // The ordinary invocation reader still requires its public source.
        // Restore the preserved original only after source-independent service
        // recovery has finished; this is not input to recovery.
        await fs.promises.rename(`${runRoot}/${runId}/retained-source.flow.ts`, `${runRoot}/${runId}/source.flow.ts`);
      }
      const first = launch("none");
      expect(first.status, first.stderr).toBe(recoveryConflict ? 1 : 0);
      const publicBefore = fs.readFileSync(`${bindingRoot}/${runId}.presentation/terminal.json`);
      const second = launch("none");
      expect(second.status, second.stderr).toBe(recoveryConflict ? 1 : 0);
      expect(fs.readFileSync(`${bindingRoot}/${runId}.presentation/terminal.json`)).toEqual(publicBefore);
      expect(fs.readFileSync(`${home}/http-requests.jsonl`)).toEqual(requests);
      if (laterBytes) expect(fs.readFileSync(project)).toEqual(laterBytes);
      if (editorBytes) expect(fs.readFileSync(project)).toEqual(editorBytes);
      if (mode === "recovery-stage") {
        expect(partialStages.size).toBeGreaterThan(0);
        for (const [name, bytes] of partialStages) expect(fs.readFileSync(`${home}/project/src/nested/${name}`)).toEqual(bytes);
      }
      expect(fs.readdirSync(base).filter(n => n.startsWith("obj_")).sort()).toEqual(objects);
      expect(fs.readdirSync(processRoot).sort()).toEqual(processNames);
      for (const [name, bytes] of originalEvidence) expect(fs.readFileSync(`${base}/final-settlement/${name}`)).toEqual(bytes);
      if (mode === "recovery-path") {
        expect(JSON.parse(fs.readFileSync(`${base}/final-settlement/application.json`, "utf8")).selectedPaths).toBeGreaterThan(1);
      }
      await fs.promises.writeFile(`${root}/recovered-owner.json`, JSON.stringify({ first, second }), { mode: 0o600 });
      code = first.status!;
    } else if (delivery) {
      const policyFile = path.join(root, "recovery-policy.json");
      await fs.promises.writeFile(policyFile, JSON.stringify(policy), { mode: 0o600 });
      const child = path.join(source, "test-native/tests/lab/private-launch-recovery-child.js");
      const launch = (cut: string) => spawnSync("/usr/bin/node",
        [child, policyFile, process.env.PI_SEMANTIC_CGROUP!, cut, runId],
        { encoding: "utf8", timeout: 100_000, env: { PATH: "/usr/bin", LANG: "C.UTF-8", PI_OFFLINE: "1" } });
      const killed = launch(mode.slice("delivery-".length));
      await fs.promises.writeFile(path.join(root, "killed-owner.json"), JSON.stringify(killed), { mode: 0o600 });
      expect(killed.signal, killed.stderr).toBe("SIGKILL");
      expect(killed.stdout).toContain(`CUT ${mode.slice("delivery-".length)}`);
      const requests = await fs.promises.readFile(path.join(home, "http-requests.jsonl"));
      const savedOutcome = await fs.promises.readFile(path.join(base, "execution-outcome.json"));
      const workspaceNames = await fs.promises.readdir(base);
      const scopeNames = await fs.promises.readdir(path.join(base, "scope-workspaces"));
      const obstruction = path.join(process.env.PI_SEMANTIC_CGROUP!, `recovery-${runId}`);
      await fs.promises.mkdir(obstruction);
      try {
        const blocked = launch("none");
        expect(blocked.status).toBe(1);
        expect(blocked.stderr).toContain("still has issued process groups");
        expect(await fs.promises.readFile(path.join(home, "http-requests.jsonl"))).toEqual(requests);
        await fs.promises.writeFile(path.join(root, "blocked-owner.json"), JSON.stringify(blocked), { mode: 0o600 });
      } finally { await fs.promises.rmdir(obstruction); }
      const first = launch("none");
      expect(first.status, first.stderr).toBe(0);
      const publicBefore = await fs.promises.readFile(`${bindingRoot}/${runId}.presentation/terminal.json`);
      const second = launch("none");
      expect(second.status, second.stderr).toBe(0);
      expect(await fs.promises.readFile(`${bindingRoot}/${runId}.presentation/terminal.json`)).toEqual(publicBefore);
      expect(await fs.promises.readFile(path.join(base, "execution-outcome.json"))).toEqual(savedOutcome);
      expect(await fs.promises.readFile(path.join(home, "http-requests.jsonl"))).toEqual(requests);
      expect(await fs.promises.readdir(base)).toEqual(workspaceNames);
      expect(await fs.promises.readdir(path.join(base, "scope-workspaces"))).toEqual(scopeNames);
      await fs.promises.writeFile(path.join(root, "recovered-owner.json"), JSON.stringify({ first, second }), { mode: 0o600 });
      code = first.status!;
    } else code = await workflowPrivilegedLauncherMain(["--run-id", runId], {
      policy, cgroupRoot: process.env.PI_SEMANTIC_CGROUP!, signal: cancellation.signal,
    });
    clearInterval(monitor); monitor = undefined;
    await fs.promises.writeFile(path.join(root, "concurrency.json"), JSON.stringify({
      productionAdmission: false, maximumSDKs, samples,
      concurrentWriters: [...heartbeats].map(([objectName, pulses]) => ({ objectName, pulses: [...pulses] })),
    }), { flag: "wx", mode: 0o600 });
    if (sampledFailure) throw sampledFailure;
    expect(code).toBe((writer && !applied) || failed || interrupted ? 1 : 0);
    if (interrupted) expect(injection).toBeTruthy();
    if (["settlement-conflict", "recovery-conflict"].includes(mode)) expect(await fs.promises.readFile(project, "utf8")).toBe("// user edit\n" + originalProject);
    else if (!applied && !["settlement-apply-cancel", "settlement-retire-cancel"].includes(mode)) {
      expect(await fs.promises.readFile(project, "utf8")).toBe(originalProject);
    }
    expect(await fs.promises.readFile(path.join(runRoot, runId, "run.sqlite"))).toEqual(before);
    expect(fs.existsSync(path.join(runRoot, runId, "proposal.sqlite"))).toBe(false);
    const result = ordinary("private-result-reader.js", [
      path.join(runRoot, runId), bindingRoot, interrupted || writer && !applied ? "waiting" : failed ? "failed" : "completed",
      interrupted ? "private-run-reconciliation-required"
        : mode === "receiptless" ? "Workflow agent ended failed"
        : ["settlement-conflict", "proposal-topology"].includes(mode) || recoveryConflict ? "private-proposal-live-conflict"
        : mode === "verification-failure" ? "private-proposal-verification-failed"
        : applied ? JSON.stringify(JSON.parse(fs.readFileSync(path.join(bindingRoot, `${runId}.presentation/terminal.json`), "utf8")).outcome.result)
          : mode === "package-audit" ? JSON.stringify({ summary: value, priorities: [] })
            : mode === "research" ? JSON.stringify({ answer: value, claims: [{ claim: value,
              sources: ["src/nested/index.js", "https://example.org/primary"] }], openQuestions: [] })
            : JSON.stringify({ summary: `Audited: ${value}` }),
    ]);
    await fs.promises.writeFile(path.join(root, "public-result.json"), result, { flag: "wx", mode: 0o600 });
    const captures = fs.readdirSync(path.join(base, "scope-workspaces"))
      .filter(name => /^snapshot-\d+-complete\.json$/u.test(name))
      .map(name => JSON.parse(fs.readFileSync(path.join(base, "scope-workspaces", name), "utf8")));
    if (mode === "receiptless") {
      // Every issued SDK group is drained/captured, even on protocol failure.
      // This observation is retained; it must not become a finalized handoff.
      expect(captures).toHaveLength(1);
      expect(fs.existsSync(path.join(processRoot, `${runId}-finalizer-1`))).toBe(false);
      const requests = fs.readFileSync(path.join(home, "http-requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(requests).toHaveLength(2);
      expect(JSON.stringify(requests[1].body.messages)).toContain("Your prior turn ended without finish_work");
      const terminal = JSON.parse(fs.readFileSync(path.join(bindingRoot, `${runId}.presentation/terminal.json`), "utf8"));
      expect(terminal.outcome.status).toBe("failed");
      expect(JSON.stringify(terminal)).toContain("after its bounded reminder");
    } else if (failed) {
      // Fail-fast may cancel an already-issued sibling; its observational
      // capture is retained, not confused with a successful handoff.
      expect(captures.length).toBeGreaterThanOrEqual(1);
      expect(captures.length).toBeLessThanOrEqual(2);
    } else if (completes) expect(captures.length).toBe(mode === "package-audit" ? 7 : mode === "goal" || mode === "research" ? 4 : ["complete", "bash-spill", "oauth-codex", "commands", "service-complete"].includes(mode) || mode.startsWith("readonly-") ? 1
      : mode === "structure" || scoped ? 4 : 3);
    expect(new Set(captures.map(capture => capture.objectName)).size).toBe(captures.length);
    if (mode === "wrong-second-evidence") {
      expect(captures).toHaveLength(1);
      expect(JSON.parse(fs.readFileSync(path.join(processRoot, `${runId}-sdk-2/process.json`), "utf8")).errors.join("\n"))
        .toContain("filesystem label changed its held producer");
      expect(fs.existsSync(path.join(processRoot, `${runId}-sdk-3`))).toBe(false);
    }
    for (const name of fs.readdirSync(processRoot).filter(name => name.startsWith(runId) && !interrupted)) {
      expect(JSON.parse(fs.readFileSync(path.join(processRoot, name, "process.json"), "utf8")))
        .toMatchObject({ drained: true, errors: [] });
    }
    if (mode === "structure" || scoped) expect(maximumSDKs).toBeGreaterThanOrEqual(2);
    if (process.env.PI_PRIVATE_QUOTA_MODE && fs.existsSync(path.join(base, "admitted.json"))) {
      const admitted = JSON.parse(fs.readFileSync(path.join(base, "admitted.json"), "utf8"));
      const quotaMode = process.env.PI_PRIVATE_QUOTA_MODE;
      expect(admitted.quota.mode).toBe(quotaMode);
      expect(admitted.qQuota.mode).toBe(quotaMode);
      expect(admitted.wQuota.mode).toBe(quotaMode);
      expect(admitted.scratch.mode).toBe(quotaMode);
      if (quotaMode === "unlimited") {
        expect(admitted.scratch).toMatchObject({ qgroupId: null, maximumReferencedBytes: null, referencedBytes: null });
      }
      expect(fs.statSync(path.join(base, admitted.qName)).uid).toBe(1000);
      expect(fs.statSync(path.join(base, admitted.wName)).uid).toBe(1000);
      for (const name of fs.readdirSync(path.join(base, "scope-workspaces")).filter(n => n.endsWith("-accounted.json"))) {
        const accounting = JSON.parse(fs.readFileSync(path.join(base, "scope-workspaces", name), "utf8"));
        expect(accounting.member.observation.mode).toBe(quotaMode);
      }
    }
    if (scoped) {
      expect([...heartbeats.values()].filter(values => values.size >= 2)).toHaveLength(2);
      const admitted = JSON.parse(fs.readFileSync(path.join(base, "admitted.json"), "utf8"));
      const parent = path.join(base, admitted.wName, "src/nested");
      expect(fs.readFileSync(path.join(parent, "index.js"), "utf8")).toBe(originalProject);
      expect(fs.existsSync(path.join(parent, "left.txt"))).toBe(false);
      expect(fs.existsSync(path.join(parent, "right.txt"))).toBe(false);
      if (completes) expect(fs.readFileSync(path.join(parent, "combined.txt"), "utf8")).toBe(`left ${value}\nright ${value}`);
      else expect(fs.existsSync(path.join(parent, "combined.txt"))).toBe(false);
    }
    if (writer) {
      const admitted = JSON.parse(fs.readFileSync(path.join(base, "admitted.json"), "utf8"));
      expect(fs.readFileSync(path.join(base, admitted.qName, "src/nested/index.js"), "utf8")).toBe(originalProject);
      if (mode === "writer") {
        const q = path.join(base, admitted.qName);
        expect(fs.readFileSync(path.join(q, "node_modules/dep/index.js"), "utf8")).toBe("export default 1;\n");
        expect(fs.existsSync(path.join(q, ".agent"))).toBe(false);
        expect(fs.statSync(path.join(q, "src/shared-link.js")).nlink).toBe(1);
        expect(admitted.ignored.count).toBe(2);
        expect(JSON.parse(fs.readFileSync(path.join(base, "q.json"), "utf8")).construction.excluded).toBe("1");
        expect(fs.readFileSync(path.join(home, "project/.agent/secret"), "utf8")).toBe("root only\n");
        expect(fs.statSync(path.join(home, "project/src/shared.js")).nlink).toBe(2);
        if (completes) {
          const inventory = JSON.parse(fs.readFileSync(path.join(base, "final-settlement/inventory.json"), "utf8"));
          expect(inventory.ignored.count).toBe(2);
          expect(inventory.entries.some((entry: { path: string }) => /^(node_modules|\.agent)(\/|$)/u.test(entry.path))).toBe(false);
        }
      }
      expect(fs.existsSync(path.join(base, "candidate"))).toBe(false);
      const settlement = path.join(base, "final-settlement");
      if (completes || mode === "verification-cancel" || mode.startsWith("settlement-")) {
        const inventory = JSON.parse(fs.readFileSync(path.join(settlement, "inventory.json"), "utf8"));
        const candidate = JSON.parse(fs.readFileSync(path.join(settlement, "candidate-complete.json"), "utf8"));
        expect(inventory.disposition).toBe("inventoried-not-accepted");
        expect(candidate.disposition).toBe("verified-candidate-not-accepted");
        expect(candidate.inventoryHash).toBe(stableHash(inventory));
        expect(candidate.actualTreeHash).toBe(candidate.expectedTreeHash);
        expect(candidate.curated.inspection.parentUuid).toBe(
          JSON.parse(fs.readFileSync(path.join(base, "admitted.json"), "utf8")).q.subvolumeUuid);
        expect(candidate.final.inspection.parentUuid).toBe("00000000-0000-0000-0000-000000000000");
        expect(candidate.final.inspection.readOnly).toBe(true);
        expect(candidate.final.inspection.subvolumeUuid).not.toBe(candidate.curated.inspection.subvolumeUuid);
        const verificationComplete = path.join(settlement, "verification-complete.json");
        if (completes || mode.startsWith("settlement-")) {
          const verification = JSON.parse(fs.readFileSync(verificationComplete, "utf8"));
          expect(verification).toMatchObject({
            candidateHash: stableHash(candidate), finalObjectName: candidate.final.objectName,
            finalTreeHash: candidate.actualTreeHash, disposition: "verification-not-acceptance",
            outcome: mode === "verification-failure" ? "failed" : "passed",
          });
          expect(verification.checks.map((check: { outcome: string }) => check.outcome))
            .toEqual(["passed", mode === "verification-failure" ? "failed" : "passed"]);
          if (!applied && !interrupted) expect(JSON.parse(result).result.summary.reason.verification).toMatchObject({
              outcome: verification.outcome, evidenceHash: stableHash(verification),
            });
          const derivatives = new Set<string>();
          for (let index = 1; index <= 2; index++) {
            const check = JSON.parse(fs.readFileSync(path.join(settlement, `verification-${index}-complete.json`), "utf8"));
            expect(check.processAbsence).toBe(true);
            expect(check.proposalExposed).toBe(false);
            expect(check.verificationWritesIncluded).toBe(false);
            expect(check.resourceEvents.pids).toMatch(/^max 0$/mu);
            expect(check.resourceEvents.memory).toMatch(/^oom_kill 0$/mu);
            const resources = JSON.parse(fs.readFileSync(path.join(processRoot, `${runId}-verification-${index}/resources.json`), "utf8"));
            // Run safety from private-launch-materialize: default per-group budget,
            // command deadline plus margin, CPU rlimit = deadline x quota.
            expect(resources.cgroup).toEqual({ "pids.max": "512", "memory.max": "4294967296",
              "cpu.max": "400000 100000", "cpu.weight": "100" });
            expect(resources.rlimitCpuSeconds).toBe(Math.ceil(resources.wallClockMs / 1000 * 4));
            const lane = JSON.parse(fs.readFileSync(path.join(processRoot, `${runId}-sdk-1/resources.json`), "utf8"));
            expect(lane).toMatchObject({ wallClockMs: 600_000, rlimitCpuSeconds: 2400,
              cgroup: { "pids.max": "512", "memory.max": "4294967296" } });
            expect(stableHash(check)).toBe(verification.checks[index - 1].evidenceHash);
            derivatives.add(check.derivativeObjectName);
            expect(fs.existsSync(path.join(base, check.derivativeObjectName, "verification-junk"))).toBe(true);
            const created = JSON.parse(fs.readFileSync(path.join(base, `scope-workspaces/verification-${index}-created.json`), "utf8"));
            expect(created.parentUuid).toBe(candidate.final.inspection.subvolumeUuid);
            const scratch = JSON.parse(fs.readFileSync(path.join(base, `scope-workspaces/verification-${index}-scratch-created.json`), "utf8"));
            expect(scratch.parentUuid).toBe(candidate.final.inspection.subvolumeUuid);
            expect(scratch.subvolumeUuid).not.toBe(created.subvolumeUuid);
            expect(check.scratchObjectName).not.toBe(check.derivativeObjectName);
            const accounting = JSON.parse(fs.readFileSync(path.join(base, `scope-workspaces/verification-${index}-scratch-accounted.json`), "utf8"));
            expect(accounting.member.objectName).toBe(check.scratchObjectName);
            expect(accounting.member.observation).toMatchObject(admitted.quota.mode === "qgroup"
              ? { mode: "qgroup", relation: true, synced: true }
              : { mode: "unlimited", synced: true });
          }
          expect(derivatives.size).toBe(2);
          expect(fs.existsSync(path.join(base, candidate.final.objectName, "verification-junk"))).toBe(false);
          expect(fs.existsSync(path.join(base, candidate.final.objectName, "verification-heartbeat"))).toBe(false);
          const acceptedPath = path.join(settlement, "accepted.json");
          expect(fs.existsSync(acceptedPath)).toBe(mode !== "verification-failure");
          if (applied || mode === "verification-failure") {
            expect(fs.existsSync(path.join(settlement, "retirement-complete.json"))).toBe(true);
            for (const name of fs.readdirSync(base).filter(n => /^obj_[a-f0-9]{32}$/u.test(n))) {
              expect(command("/usr/bin/btrfs", ["property", "get", "-ts", path.join(base, name), "ro"]).trim()).toBe("ro=true");
            }
          }
          if (applied) {
            const application = JSON.parse(fs.readFileSync(path.join(settlement, "application.json"), "utf8"));
            expect(application.outcome).toBe("applied");
            expect(application.conflicts).toEqual([]);
            for (const entry of inventory.entries.filter((e: { action: string }) => e.action === "select"
              && !["recovery-history", "recovery-application"].includes(mode))) {
              const live = path.join(home, "project", entry.path), final = path.join(base, candidate.final.objectName, entry.path);
              if (entry.after.kind === "absent") expect(fs.existsSync(live)).toBe(false);
              else if (entry.after.kind === "file") expect(fs.readFileSync(live)).toEqual(fs.readFileSync(final));
              else if (entry.after.kind === "symlink") expect(fs.readlinkSync(live)).toBe(fs.readlinkSync(final));
            }
          } else if (["settlement-conflict", "proposal-topology"].includes(mode) || recoveryConflict) {
            expect(JSON.parse(fs.readFileSync(path.join(settlement, "application.json"), "utf8")).outcome).toBe("conflicted");
            expect(fs.existsSync(path.join(settlement, "retirement-complete.json"))).toBe(false);
            expect(fs.existsSync(path.join(home, "project/src/nested/created.txt"))).toBe(false);
          }
        } else expect(fs.existsSync(verificationComplete)).toBe(false);
        if (mode === "proposal-topology") {
          const root = path.join(base, candidate.final.objectName, "src/nested");
          expect(fs.statSync(path.join(root, "mode-directory")).mode & 0o7777).toBe(0o755);
          // Complete F remains valid, but the whole live application refuses
          // nonempty old-directory removal before any other selected write.
          const live = path.join(home, "project/src/nested");
          expect(fs.statSync(path.join(live, "mode-directory")).mode & 0o7777).toBe(0o700);
          expect(fs.readFileSync(path.join(live, "old-directory/leaf"), "utf8")).toBe("moved");
          expect(fs.existsSync(path.join(live, "moved-directory"))).toBe(false);
          expect(fs.statSync(path.join(live, "becomes-directory")).isFile()).toBe(true);
          expect(fs.readFileSync(path.join(home, "project/src/nested/mode-directory/keep"), "utf8")).toBe("unselected");
          expect(fs.readFileSync(path.join(root, "moved-directory/leaf"), "utf8")).toBe("moved");
          expect(fs.readFileSync(path.join(root, "becomes-directory/new"), "utf8")).toBe("new");
          expect(fs.readlinkSync(path.join(root, "safe-link"))).toBe("moved-directory/leaf");
          expect(fs.existsSync(path.join(root, "old-directory"))).toBe(false);
          expect(inventory.entries.some((entry: { path: string }) => entry.path === "src/nested/old-directory/leaf")).toBe(true);
          expect(inventory.entries.some((entry: { path: string }) => entry.path === "src/nested/moved-directory/leaf")).toBe(true);
        }
        expect(fs.existsSync(path.join(settlement, "send-complete.json"))).toBe(false);
        expect(JSON.parse(fs.readFileSync(path.join(settlement, "publisher-complete.json"), "utf8")).processAbsence).toBe(true);
      } else {
        expect(fs.existsSync(path.join(settlement, "candidate-complete.json"))).toBe(false);
        if (mode === "proposal-publisher-cancel") {
          expect(fs.existsSync(path.join(settlement, "inventory-complete.json"))).toBe(true);
          expect(fs.existsSync(path.join(base, "scope-workspaces/candidate-F-created.json"))).toBe(false);
        }
      }
      const finalComplete = path.join(base, "final-proposal-complete.json");
      expect(fs.existsSync(finalComplete)).toBe(completes || optimizationFinalDrift || mode.startsWith("settlement-") || ["proposal-publisher-cancel", "verification-cancel"].includes(mode));
      if (completes) {
        const final = JSON.parse(fs.readFileSync(finalComplete, "utf8"));
        const envelope = JSON.parse(fs.readFileSync(path.join(base, "final-proposal-plan.json"), "utf8"));
        expect(final).toMatchObject({ runId, admissionHash: stableHash(admitted),
          planHash: stableHash(envelope), disposition: "preflight-not-settlement" });
        expect(envelope.proposal.inspection.readOnly).toBe(true);
        expect(envelope.proposal.inspection.parentUuid).toBe(envelope.source.authority.subvolumeUuid);
        expect(final.proposalObjectName).toBe(envelope.proposal.objectName);
        const finalPath = path.join(base, final.proposalObjectName, "src/nested");
        if (mode === "proposal-large") {
          expect(fs.statSync(path.join(base, "final-proposal-plan.json")).size).toBeGreaterThan(65_536);
          expect(envelope.plan.entries.filter((e: { path: string }) => e.path.startsWith("src/nested/bulk-"))).toHaveLength(200);
          for (let n = 0; n < 200; n++) expect(fs.readFileSync(path.join(finalPath, `bulk-${n}`), "utf8")).toBe(`retained ${n}`);
        }
        if (optimization) {
          const events = fs.readdirSync(processRoot).filter(n => /^experiment-\d+-complete.json$/u.test(n))
            .sort().map(n => JSON.parse(fs.readFileSync(path.join(processRoot, n), "utf8")));
          expect(envelope.source.objectName).toBe(events.at(-1).restoration.current);
          expect(envelope.source.objectName).not.toBe(admitted.wName);
          expect(JSON.parse(fs.readFileSync(path.join(finalPath, "cost.json"), "utf8"))).toEqual({ cost: 5 });
          expect(fs.existsSync(path.join(finalPath, "rejected.txt"))).toBe(false);
        } else expect(envelope.source.objectName).toBe(admitted.wName);
        if (scoped) {
          expect(fs.existsSync(path.join(finalPath, "left.txt"))).toBe(false);
          expect(fs.existsSync(path.join(finalPath, "right.txt"))).toBe(false);
          expect(fs.readFileSync(path.join(finalPath, "combined.txt"), "utf8")).toBe(`left ${value}\nright ${value}`);
          // The ancestor worker also wrote these two files in root W before
          // forking. Unpublished does not mean excluded from the final root.
          expect(envelope.plan.entries.map((e: { path: string }) => e.path)).toEqual([
            "src/nested/combined.txt", "src/nested/seed.txt", "src/nested/unpublished-seed.log",
          ]);
        }
      }
      for (const objectName of fs.readdirSync(base).filter(name => /^obj_[a-f0-9]{32}$/u.test(name))) {
        const heartbeat = path.join(base, objectName, "src/nested/heartbeat.txt");
        if (!fs.existsSync(heartbeat)) continue;
        const bytes = await fs.promises.readFile(heartbeat);
        await new Promise(resolve => setTimeout(resolve, 80));
        expect(await fs.promises.readFile(heartbeat)).toEqual(bytes);
      }
    }
    if (mode === "writer-quota-drift") {
      expect(fs.existsSync(path.join(processRoot, `${runId}-sdk-1/access.json`))).toBe(false);
      const admitted = JSON.parse(fs.readFileSync(path.join(base, "admitted.json"), "utf8"));
      expect(fs.existsSync(path.join(base, admitted.wName, "src/nested/created.txt"))).toBe(false);
    }
    if (optimization && completes) {
      const results = fs.readdirSync(processRoot).filter(n => /^experiment-\d+-complete.json$/u.test(n))
        .sort().map(n => JSON.parse(fs.readFileSync(path.join(processRoot, n), "utf8")));
      expect(results.map(r => r.receipt.disposition)).toEqual(["accepted", "accepted", "rejected"]);
      const restored = path.join(base, results[2].restoration.current, "src/nested");
      expect(JSON.parse(fs.readFileSync(path.join(restored, "cost.json"), "utf8"))).toEqual({ cost: 5 });
      expect(fs.readFileSync(path.join(restored, "best.txt"), "utf8")).toBe("retained");
      expect(fs.existsSync(path.join(restored, "rejected.txt"))).toBe(false);
      expect(fs.existsSync(path.join(restored, "forbidden.txt"))).toBe(false);
      const binding = JSON.parse(fs.readFileSync(path.join(base, "final-measured-best.json"), "utf8"));
      const best = JSON.parse(fs.readFileSync(path.join(base, "scratch/measure-2-parser-notes/measurement.json"), "utf8"));
      const final = JSON.parse(fs.readFileSync(path.join(base, "final-proposal-plan.json"), "utf8"));
      expect(binding).toMatchObject({ measurementId: best.measurementId,
        checkpointHash: best.checkpoint.checkpointHash, stateHash: best.checkpoint.stateHash });
      expect(final.plan.proposalHash).toBe(best.checkpoint.stateHash);
      if (mode === "optimization-outside-paths") {
        const measurement = JSON.parse(fs.readFileSync(path.join(base, "scratch/measure-3-parser-notes/measurement.json"), "utf8"));
        expect(measurement.evaluation).toMatchObject({ acceptable: false, scopeValid: false });
        expect(measurement.observations.cost.value).toBe(1);
        expect(measurement.checkpoint.changedPaths).toContain("src/nested/forbidden.txt");
      }
      if (mode === "optimization-evaluator-drift") {
        const first = JSON.parse(fs.readFileSync(path.join(base, "scratch/measure-1-parser-notes/measurement.json"), "utf8"));
        const changed = JSON.parse(fs.readFileSync(path.join(base, "scratch/measure-3-parser-notes/measurement.json"), "utf8"));
        expect(changed.evaluation).toMatchObject({ acceptable: false, scopeValid: false });
        // Both mutable evaluator files now claim zero; the original bundle
        // still measures the actual subject's worse cost, twenty.
        expect(changed.observations.cost.value).toBe(20);
        expect(changed.checkpoint.changedPaths).toContain("src/nested/benchmark.mjs");
        expect(changed.checkpoint.changedPaths).toContain("src/nested/benchmark-helper.mjs");
        expect(changed.environment.data.execution.evaluator).toEqual(first.environment.data.execution.evaluator);
        expect(changed.environment.data.execution.evaluator.files).toHaveLength(2);
        expect(changed.environment.hash).toBe(first.environment.hash);
        expect(fs.readFileSync(path.join(restored, "benchmark-helper.mjs"), "utf8")).toContain("readFileSync('cost.json'");
      }
    }
    if (optimizationFinalDrift) {
      expect(captures).toHaveLength(3);
      expect(fs.existsSync(path.join(base, "final-proposal-complete.json"))).toBe(true);
      expect(fs.existsSync(path.join(base, "final-measured-best.json"))).toBe(false);
      expect(fs.existsSync(path.join(base, "final-settlement"))).toBe(false);
      const best = JSON.parse(fs.readFileSync(path.join(base, "scratch/measure-2-parser-notes/measurement.json"), "utf8"));
      const final = JSON.parse(fs.readFileSync(path.join(base, "final-proposal-plan.json"), "utf8"));
      expect(final.plan.proposalHash).not.toBe(best.checkpoint.stateHash);
    }
    if (resources && completes) {
      const frames = fs.readdirSync(path.join(processRoot, "relay")).filter(name => /^\d+\.request$/u.test(name))
        .map(name => fs.readFileSync(path.join(processRoot, "relay", name), "utf8"));
      const requests = frames.map(frame => JSON.parse(frame));
      expect(new Set(requests.filter(r => r.model).map(r => r.model.id)).size).toBe(3);
      expect(requests.filter(r => r.kind === "web_search")).toHaveLength(1);
      expect(frames.join("")).not.toMatch(/private-search-fixture|private-launch-fixture/);
      expect(JSON.parse(fs.readFileSync(path.join(base, "host-inference/research/001/result.json"), "utf8")))
        .toMatchObject({ status: "ok", value: { results: [{ url: "https://example.org/primary" }] } });
    }
    expect(fs.existsSync(path.join(base, "execution-complete.json"))).toBe(completes || failed);
    if (fs.existsSync(process.env.PI_SEMANTIC_CGROUP!)) {
      expect((await fs.promises.readdir(process.env.PI_SEMANTIC_CGROUP!, { withFileTypes: true })).filter(entry => entry.isDirectory())).toEqual([]);
    }
    if (mode.startsWith("service-")) {
      expect(fs.existsSync(`/sys/fs/cgroup/system.slice/${proposalCoordinatorUnitName(runId)}`)).toBe(false);
      if (mode === "service-complete") {
        const requestBytes = await fs.promises.readFile(path.join(home, "http-requests.jsonl"));
        const terminalBytes = await fs.promises.readFile(`${bindingRoot}/${runId}.presentation/terminal.json`);
        // The saved private invocation, not vanished public source, must drive
        // terminal-only service startup. Preserve the original file by rename.
        await fs.promises.rename(path.join(runRoot, runId, "source.flow.ts"),
          path.join(runRoot, runId, "retained-source.flow.ts"));
        expect(await launchWorkflowPrivilegedProposalCoordinator(runId, {
          policy, systemdManagerPath: path.join(runtime, "native/workflow-systemd-manager-worker"),
        })).toEqual({ status: "started" });
        const deadline = Date.now() + 20_000;
        for (;;) {
          const state = await inspectPrivilegedCoordinatorSystemUnit(runId, path.join(runtime, "native/workflow-systemd-manager-worker"));
          if (!["active", "activating", "reloading", "deactivating"].includes(state.activeState)) break;
          if (Date.now() > deadline) throw new Error("Terminal-only service did not finish");
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(await fs.promises.readFile(path.join(home, "http-requests.jsonl"))).toEqual(requestBytes);
        expect(await fs.promises.readFile(`${bindingRoot}/${runId}.presentation/terminal.json`)).toEqual(terminalBytes);
      } else {
        await expect(launchWorkflowPrivilegedProposalCoordinator(runId, {
          policy, systemdManagerPath: path.join(runtime, "native/workflow-systemd-manager-worker"),
        })).rejects.toThrow("reconciliation required");
      }
    }
    const requestLog = path.join(home, "http-requests.jsonl");
    const requestsBefore = fs.existsSync(requestLog) ? fs.readFileSync(requestLog) : undefined;
    expect(await workflowPrivilegedLauncherMain(["--run-id", runId], {
      policy, cgroupRoot: process.env.PI_SEMANTIC_CGROUP!,
    })).toBe(completes && (!writer || applied) ? 0 : 1);
    expect(fs.existsSync(requestLog) ? fs.readFileSync(requestLog) : undefined).toEqual(requestsBefore);
    await fs.promises.writeFile(path.join(root, "launch-result.json"), JSON.stringify({
      productionAdmission: false, runId, mode, code, maximumSDKs, captures, injection,
    }), { flag: "wx", mode: 0o600 });
  } finally {
    if (monitor) clearInterval(monitor);
    provider.stdin.end(); provider.kill("SIGTERM");
    await providerExit;
  }
}, 120_000);
