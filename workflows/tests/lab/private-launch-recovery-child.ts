import fs from "node:fs";
import { workflowPrivilegedLauncherMain } from "../../src/runtime/privileged-launcher.js";
import { terminalPresentationStagingPath } from "../../src/runtime/terminal-evidence-files.js";
import { PrivateSettlementStore } from "../../src/runtime/private-settlement-store.js";
import { BtrfsProposalLiveApplyBackend } from "../../src/proposals/live-apply-backend.js";
import { BtrfsNativeHelper } from "../../src/workspaces/btrfs-native.js";

// Guest root, fixture-selected fault injection only. Never included in dist.
const [policyFile, cgroupRoot, cut, runId] = process.argv.slice(2);
if (process.geteuid?.() !== 0 || !policyFile || !cgroupRoot || !runId
  || !["none", "execution", "written", "linked", "synced", "prepared", "accepted", "apply-intent",
    "rename", "path", "application", "retire-intent", "retire-sealed", "retire-complete",
    "retirement", "scratch-intent", "scratch-sealed", "scratch-complete", "semantic", "stage"].includes(cut!)) throw new Error("Invalid recovery fixture");
const policy = JSON.parse(await fs.promises.readFile(policyFile, "utf8"));
const base = `${policy.bindingRoot}/${runId}.workspace-intake/workspace`;
const presentation = `${policy.bindingRoot}/${runId}.presentation`;
const terminal = `${presentation}/terminal.json`;
const staging = terminalPresentationStagingPath(terminal);
const kill = () => { process.stdout.write(`CUT ${cut}\n`); process.kill(process.pid, "SIGKILL"); };
if (cut !== "none") {
  const accept = PrivateSettlementStore.prototype.accept;
  PrivateSettlementStore.prototype.accept = function(review) {
    const result = accept.call(this, review);
    if (cut === "accepted") kill();
    return result;
  };
  const publish = BtrfsProposalLiveApplyBackend.prototype.publish;
  BtrfsProposalLiveApplyBackend.prototype.publish = async function(...args) {
    const result = await publish.apply(this, args);
    if (cut === "path") kill();
    return result;
  };
  const rename = BtrfsNativeHelper.prototype.renameWithinHost;
  BtrfsNativeHelper.prototype.renameWithinHost = async function(options) {
    await rename.call(this, options);
    if (cut === "rename" && (options.fromName.startsWith(".pi-live-apply-")
      || options.toName.startsWith(".pi-live-apply-"))) kill();
  };
  const seal = BtrfsNativeHelper.prototype.sealHeld;
  BtrfsNativeHelper.prototype.sealHeld = async function(handle, before) {
    const result = await seal.call(this, handle, before);
    const named = await fs.promises.realpath(`/proc/self/fd/${handle.fd}`);
    if (!before.readOnly && ((cut === "retire-sealed" && named.startsWith(`${base}/obj_`))
      || (cut === "scratch-sealed" && named === `${base}/scratch`))) kill();
    return result;
  };
  const open = fs.promises.open.bind(fs.promises), link = fs.promises.link.bind(fs.promises);
  fs.promises.open = async (...args) => {
    const handle = await open(...args);
    const named = await fs.promises.realpath(`/proc/self/fd/${handle.fd}`);
    if (cut === "stage" && /^\.pi-live-apply-[a-f0-9]+\.stage$/u.test(named.split("/").at(-1)!)) {
      const write = handle.write.bind(handle);
      handle.write = (async (buffer: Uint8Array, offset: number, length: number, position: number | null) => {
        const result = await write(buffer, offset, Math.max(1, Math.floor(length / 2)), position);
        kill(); return result;
      }) as typeof handle.write;
    }
    if (cut === "written" && named === staging) {
      const write = handle.write.bind(handle);
      handle.write = (async (...args: Parameters<typeof write>) => {
        const result = await write(...args);
        kill();
        return result;
      }) as typeof handle.write;
    }
    if ([base, presentation, `${base}/final-settlement`, `${base}/scope-workspaces`].includes(named)) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await sync();
        if (cut === "execution" && named === base && fs.existsSync(`${base}/execution-complete.json`)
          && fs.statSync(`${base}/execution-complete.json`).nlink === 1) kill();
        if (cut === "synced" && named === presentation && fs.existsSync(terminal)
          && fs.statSync(terminal).nlink === 1) kill();
        const watched: Record<string, string> = {
          prepared: `${base}/final-settlement/recovery-complete.json`,
          "apply-intent": `${base}/final-settlement/apply-00001-intent.json`,
          application: `${base}/final-settlement/application.json`,
          retirement: `${base}/final-settlement/retirement-complete.json`,
          "scratch-intent": `${base}/scratch-retirement-intent.json`,
          "scratch-complete": `${base}/scratch-retirement-complete.json`,
          semantic: `${base}/semantic-complete.json`,
        };
        const target = watched[cut!];
        if (target && fs.existsSync(target) && fs.statSync(target).nlink === 1) kill();
        if (["retire-intent", "retire-complete"].includes(cut!) && named === `${base}/scope-workspaces`) {
          for (const name of fs.readdirSync(named).filter(n => n.startsWith("retire-") && n.endsWith("-intent.json"))) {
            const intent = JSON.parse(fs.readFileSync(`${named}/${name}`, "utf8"));
            if (!intent.before.readOnly && fs.statSync(`${named}/${name}`).nlink === 1
              && (cut === "retire-intent" || fs.existsSync(`${named}/${name.replace("-intent", "-complete")}`))) kill();
          }
        }
      };
    }
    return handle;
  };
  fs.promises.link = async (source, target) => {
    await link(source, target);
    if (cut === "linked" && await fs.promises.realpath(String(target)) === terminal) kill();
  };
}
process.exitCode = await workflowPrivilegedLauncherMain(["--run-id", runId], { policy, cgroupRoot });
