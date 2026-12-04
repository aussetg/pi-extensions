import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { verifyWorkflowRelease, createWorkflowInstalledReleaseAttestation } from "../../src/runtime/release-manifest.js";
import { stableHash } from "../../src/utils/hashes.js";
import { stableJson } from "../../src/utils/stable-json.js";
if (process.geteuid?.() !== 0) throw new Error("Guest release sealing requires root");
const [root, source, evidence] = process.argv.slice(2);
if (!root || !source || !evidence) throw new Error("Missing release sealing arguments");
// The release consumes the builder's frozen dependency copy. Rechecking the
// later source dependency directory would compare a different input tree.
// Bind the independently selected manifest hash and its complete bundled files.
const release = await verifyWorkflowRelease(root, `sha256:${path.basename(root)}`, {
  requireRootOwnership: true,
});
const catalog = [];
for (const entry of [...release.manifest.files,
  { path: "release.json", bytes: (await fs.promises.stat(release.manifestPath)).size },
].sort((a, b) => a.path.localeCompare(b.path))) {
  const text = execFileSync(path.join(source, "dist/native/workflow-fsverity"), ["seal", path.join(root, entry.path)]).toString().trim();
  const match = /^fsverity-v1 (sha256:[a-f0-9]{64}) (\d+)$/u.exec(text);
  if (!match || Number(match[2]) !== entry.bytes) throw new Error("Guest seal receipt changed");
  catalog.push({ path: entry.path, digest: match[1], bytes: entry.bytes });
}
const seal = {
  releaseManifestFsVerityDigest: catalog.find(f => f.path === "release.json")!.digest!,
  sealedFileCount: catalog.length, sealedBytes: catalog.reduce((sum, f) => sum + f.bytes, 0),
  sealCatalogHash: stableHash({ format: "pi-workflow-fsverity-catalog", formatVersion: 1, files: catalog }),
};
const attestation = path.join(evidence, "release-attestation.json");
await fs.promises.writeFile(attestation, stableJson(await createWorkflowInstalledReleaseAttestation(release, seal)) + "\n",
  { flag: "wx", mode: 0o600 });
execFileSync(path.join(source, "dist/native/workflow-fsverity"), ["seal", attestation]);
await fs.promises.writeFile(path.join(evidence, "release-seal.json"), JSON.stringify({
  productionAdmission: false, root, seal, catalog,
}));
