import fs from "node:fs";
import path from "node:path";
import { WorkflowProposalInventoryBuilder } from "../proposals/inventory-builder.js";
import { stableJson } from "../utils/stable-json.js";

const [manifestPath] = process.argv.slice(2);
if (!manifestPath || process.argv.length !== 3) {
  throw new Error("Proposal inventory parser requires one manifest");
}

const manifest = await readPrivateManifest(manifestPath);
const builder = new WorkflowProposalInventoryBuilder(manifest.stateReader);
const result = await builder.build({
  request: manifest.request,
  collectorReceipt: manifest.collectorReceipt,
  sourcePath: manifest.sourcePath,
  proposalPath: manifest.proposalPath,
  streamPath: manifest.streamPath,
  evidenceDirectory: manifest.evidenceDirectory,
  completedAt: manifest.completedAt,
});

process.stdout.write(`${stableJson({
  format: "pi-workflow-proposal-inventory-parser-complete",
  formatVersion: 1,
  transitionId: result.inventory.transitionId,
  inventoryHash: result.inventory.inventoryHash,
  protectedSetHash: result.protectedSet.protectedSetHash,
  comparisonReceiptHash: result.comparisonReceipt.receiptHash,
  builderReceiptHash: result.builderReceipt.receiptHash,
  builderReceiptPath: result.artifactPaths.builderReceipt,
  productionAdmission: false,
})}\n`);

async function readPrivateManifest(value) {
  if (
    typeof value !== "string"
    || value !== path.resolve(value)
    || value.includes("\0")
  ) {
    throw new Error("Proposal parser manifest path is invalid");
  }
  const status = await fs.promises.lstat(value, { bigint: true });
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.nlink !== 1n
    || status.uid !== 1000n
    || status.gid !== 1000n
    || (status.mode & 0o777n) !== 0o600n
    || status.size < 2n
    || status.size > 1024n * 1024n
  ) {
    throw new Error("Proposal parser manifest file is unsafe");
  }
  const bytes = await fs.promises.readFile(value);
  const after = await fs.promises.lstat(value, { bigint: true });
  if (
    status.dev !== after.dev
    || status.ino !== after.ino
    || status.size !== after.size
    || status.mtimeNs !== after.mtimeNs
    || status.ctimeNs !== after.ctimeNs
  ) {
    throw new Error("Proposal parser manifest changed while reading");
  }
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Proposal parser manifest JSON is invalid");
  }
  const keys = [
    "collectorReceipt",
    "completedAt",
    "evidenceDirectory",
    "format",
    "formatVersion",
    "productionAdmission",
    "proposalPath",
    "request",
    "sourcePath",
    "stateReader",
    "streamPath",
  ];
  if (
    !parsed
    || typeof parsed !== "object"
    || Array.isArray(parsed)
    || Object.keys(parsed).sort().join(",") !== keys.sort().join(",")
    || parsed.format !== "pi-workflow-proposal-inventory-parser-manifest"
    || parsed.formatVersion !== 1
    || parsed.productionAdmission !== false
  ) {
    throw new Error("Proposal parser manifest is invalid");
  }
  return parsed;
}
