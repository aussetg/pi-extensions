import fs from "node:fs";
import { createHash } from "node:crypto";
import type { privateFinalProposalPlan } from "./private-final-plan.js";
import { proposalProtectionReasons } from "../proposals/inventory.js";
import { isWorkflowInternalProposalPath } from "../proposals/settlement-contract.js";
import { stableHash } from "../utils/hashes.js";
import { WORKFLOW_STORAGE_POLICY } from "../workspaces/storage-policy.js";
import { DIR, READ, fd } from "./held.js";
import { WORKER_UID } from "./identities.js";

type Entry = ReturnType<typeof privateFinalProposalPlan>["entries"][number];
const depth = (entry: Entry) => entry.path.split("/").length;
function name(value: string) {
  if (!value || Buffer.byteLength(value) > 4096 || /[\0\\]/u.test(value)
    || value.split("/").some(p => !p || p === "." || p === "..")
    || isWorkflowInternalProposalPath(value)) throw new Error("Private projection path refused");
}
async function parent(root: fs.promises.FileHandle, relative: string) {
  name(relative);
  let current = await fs.promises.open(`${fd(root)}/.`, DIR);
  const device = (await current.stat()).dev;
  try {
    for (const component of relative.split("/").slice(0, -1)) {
      const child = await fs.promises.open(`${fd(current)}/${component}`, DIR);
      const old = current; current = child;
      await old.close();
      if ((await current.stat()).dev !== device) throw new Error("Private projection crossed a filesystem");
    }
    return current;
  } catch (error) { await current.close(); throw error; }
}
const leaf = (relative: string) => relative.split("/").at(-1)!;

/** Byte copying only, in a disposable unprivileged publisher. C is a fresh Q
 * derivative, never root W. No directory links are followed, no recursive
 * deletion is used, and unselected inodes are neither copied nor replaced. */
export async function projectPrivateFinalFiles(
  proposal: fs.promises.FileHandle, curated: fs.promises.FileHandle, entries: readonly Entry[],
) {
  if (entries.length > WORKFLOW_STORAGE_POLICY.inventory.maximumChangedPaths || new Set(entries.map(e => e.path)).size !== entries.length) {
    throw new Error("Private projection entries exceed bounds or repeat");
  }
  const selected = entries.filter(entry => entry.action === "select");
  for (const entry of entries) {
    name(entry.path);
    const reasons = proposalProtectionReasons(entry);
    if (stableHash(reasons) !== stableHash(entry.reasons)
      || entry.action !== (reasons.length ? "exclude" : "select")) throw new Error("Private projection changed fixed selection");
  }
  // Never recursively remove a directory: all removed descendants must have
  // their own selected entries, otherwise rmdir fails and C stays unresolved.
  for (const entry of [...selected].sort((a, b) => depth(b) - depth(a))) {
    if (entry.before.kind === "absent" || entry.before.kind === "directory" && entry.after.kind === "directory") continue;
    const directory = await parent(curated, entry.path);
    try {
      const target = `${fd(directory)}/${leaf(entry.path)}`;
      if (entry.before.kind === "directory") await fs.promises.rmdir(target);
      else await fs.promises.unlink(target);
      await directory.sync();
    } finally { await directory.close(); }
  }
  for (const entry of [...selected].sort((a, b) => depth(a) - depth(b))) {
    if (entry.after.kind !== "directory") continue;
    const directory = await parent(curated, entry.path);
    try {
      const target = `${fd(directory)}/${leaf(entry.path)}`;
      if (entry.before.kind !== "directory") await fs.promises.mkdir(target, { mode: 0o700 });
      const child = await fs.promises.open(target, DIR);
      try { await child.chmod(entry.after.mode | 0o700); await child.sync(); }
      finally { await child.close(); }
      await directory.sync();
    } finally { await directory.close(); }
  }
  let bytes = 0;
  for (const entry of selected) {
    const after = entry.after;
    if (after.kind === "absent" || after.kind === "directory") continue;
    if (after.kind !== "file" && after.kind !== "symlink") throw new Error("Private projection type refused");
    const destination = await parent(curated, entry.path);
    try {
      const target = `${fd(destination)}/${leaf(entry.path)}`;
      if (after.kind === "symlink") {
        await fs.promises.symlink(Buffer.from(after.targetBase64, "base64"), target);
      } else {
        const sourceParent = await parent(proposal, entry.path);
        try {
          const source = await fs.promises.open(`${fd(sourceParent)}/${leaf(entry.path)}`, READ);
          try {
            const stat = await source.stat();
            bytes += stat.size;
            if (!stat.isFile() || stat.nlink !== 1 || stat.size !== Number(after.bytes)
              || stat.size > 64 * 1024 * 1024 || bytes > 256 * 1024 * 1024) throw new Error("Private projection source refused");
            const output = await fs.promises.open(target,
              fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
            try {
              const buffer = Buffer.alloc(65536), hash = createHash("sha256");
              let offset = 0;
              while (offset < stat.size) {
                const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, stat.size - offset), offset);
                if (!bytesRead) throw new Error("Private projection source shortened");
                hash.update(buffer.subarray(0, bytesRead));
                let written = 0;
                while (written < bytesRead) {
                  const n = (await output.write(buffer, written, bytesRead - written, offset + written)).bytesWritten;
                  if (!n) throw new Error("Private projection write stalled");
                  written += n;
                }
                offset += bytesRead;
              }
              if (`sha256:${hash.digest("hex")}` !== after.sha256) throw new Error("Private projection source digest changed");
              await output.chmod(after.mode);
              await output.sync();
            } finally { await output.close(); }
          } finally { await source.close(); }
        } finally { await sourceParent.close(); }
      }
      await destination.sync();
    } finally { await destination.close(); }
  }
  for (const entry of [...selected].sort((a, b) => depth(b) - depth(a))) {
    if (entry.after.kind !== "directory") continue;
    const directory = await parent(curated, entry.path);
    try {
      const child = await fs.promises.open(`${fd(directory)}/${leaf(entry.path)}`, DIR);
      try { await child.chmod(entry.after.mode); await child.sync(); }
      finally { await child.close(); }
    } finally { await directory.close(); }
  }
  await curated.sync();
  return { selectedPaths: selected.length, copiedBytes: bytes };
}

export async function publishPrivateFinal(config: { planHash: string }) {
  if (process.geteuid?.() !== WORKER_UID) throw new Error("Private publisher lacks issued identity");
  const input = await fs.promises.open("/inputs/plan.json", READ);
  let plan: ReturnType<typeof privateFinalProposalPlan>;
  try {
    const stat = await input.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024) throw new Error("Private publisher plan exceeds bound");
    plan = JSON.parse(await input.readFile("utf8"));
  } finally { await input.close(); }
  if (stableHash(plan) !== config.planHash) throw new Error("Private publisher plan changed");
  const proposal = await fs.promises.open("/inputs/incoming/proposal/workspace", DIR);
  try {
    const curated = await fs.promises.open("/workspace", DIR);
    try { return { planHash: config.planHash, ...await projectPrivateFinalFiles(proposal, curated, plan.entries) }; }
    finally { await curated.close(); }
  } finally { await proposal.close(); }
}
