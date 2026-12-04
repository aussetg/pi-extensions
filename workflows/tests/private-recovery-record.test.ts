import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { modelRootFileCustody } from "./fixtures/root-file-custody.js";
import { publishPrivateRecoveryBundle, readPrivateRecoveryBundle } from "../src/runtime/private-recovery-record.js";
import { stableHash } from "../src/utils/hashes.js";
afterEach(() => vi.restoreAllMocks());
async function fixture(work: (root: string) => Promise<void>) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "private-recovery-"));
  modelRootFileCustody(root);
  try { await work(root); } finally { vi.restoreAllMocks(); await fs.promises.rm(root, { recursive: true, force: true }); }
}
it.each([null, false, 0, ""])("commits exact recovery facts including a falsy authored result: %j", async result => {
  await fixture(async root => {
    const bundle = { result, objects: ["Q", "W", "P", "F"] };
    expect(await publishPrivateRecoveryBundle(root, bundle)).toBe(stableHash(bundle));
    expect(await readPrivateRecoveryBundle(root)).toEqual({ value: bundle, hash: stableHash(bundle) });
    expect(await publishPrivateRecoveryBundle(root, bundle)).toBe(stableHash(bundle));
    await expect(publishPrivateRecoveryBundle(root, { ...bundle, result: "substitute" })).rejects.toThrow();
  });
});
it("requires the last completion marker and rejects changed body bytes", async () => {
  await fixture(async root => {
    await publishPrivateRecoveryBundle(root, { result: "original" });
    const marker = await fs.promises.readFile(`${root}/recovery-complete.json`);
    await fs.promises.unlink(`${root}/recovery-complete.json`);
    await expect(readPrivateRecoveryBundle(root)).rejects.toThrow("no committed recovery bundle");
    await fs.promises.writeFile(`${root}/recovery-complete.json`, marker, { mode: 0o600 });
    await fs.promises.writeFile(`${root}/recovery.json`, '{"result":"changed"}\n', { mode: 0o600 });
    await expect(readPrivateRecoveryBundle(root)).rejects.toThrow("changed");
  });
});
