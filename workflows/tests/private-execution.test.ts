import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { executePrivateWorkspaceWorkflow } from "../src/runtime/private-execution.js";
import { withPrivateWorkspace } from "../src/runtime/private-workspace.js";
import { copyStorageDatabase } from "../src/runtime/storage-admission-custody.js";
import { modelRootFileCustody } from "./fixtures/root-file-custody.js";

vi.mock("../src/runtime/private-workspace.js", () => ({ withPrivateWorkspace: vi.fn() }));
vi.mock("../src/runtime/storage-admission-custody.js", () => ({ copyStorageDatabase: vi.fn() }));

it("opens execution beneath held directories and retains an interrupted copy without relaunch", async () => {
  // Directory I/O is real; custody and the enclosing workspace are modeled.
  // This does not launch an SDK worker or establish privileged admission.
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "private-execution-"));
  const runId = `flow_${"a".repeat(32)}`;
  const workspacePath = path.join(root, "workspace");
  const intakePath = path.join(root, "intake");
  await fs.promises.mkdir(workspacePath, { mode: 0o700 });
  await fs.promises.mkdir(intakePath, { mode: 0o700 });
  await fs.promises.writeFile(path.join(intakePath, "run.sqlite"), "retained input", { mode: 0o600 });
  const directory = await fs.promises.open(workspacePath, "r");
  const intake = await fs.promises.open(intakePath, "r");
  const runSemantic = vi.fn();
  const interrupted = new Error("copy interrupted");
  modelRootFileCustody(root);
  vi.mocked(withPrivateWorkspace).mockImplementation(async (_runId, _policy, _storage, operate) =>
    operate({ directory, scratch: directory, checkScratch: async () => {}, intake, admissionHash: `sha256:${"b".repeat(64)}` } as never));
  vi.mocked(copyStorageDatabase).mockRejectedValue(interrupted);
  try {
    await expect(executePrivateWorkspaceWorkflow(runId, {} as never, {} as never, runSemantic))
      .rejects.toBe(interrupted);
    const execution = path.join(workspacePath, "execution", runId);
    expect(JSON.parse(await fs.promises.readFile(path.join(workspacePath, "execution-intent.json"), "utf8")))
      .toMatchObject({ runId, productionAdmission: false });
    expect(fs.existsSync(path.join(execution, "run.sqlite"))).toBe(true);
    expect(fs.existsSync(path.join(workspacePath, "execution-complete.json"))).toBe(false);
    await expect(executePrivateWorkspaceWorkflow(runId, {} as never, {} as never, runSemantic))
      .rejects.toMatchObject({ code: "EEXIST" });
    expect(copyStorageDatabase).toHaveBeenCalledOnce();
    expect(runSemantic).not.toHaveBeenCalled();
    expect(await fs.promises.readFile(path.join(intakePath, "run.sqlite"), "utf8")).toBe("retained input");
  } finally {
    vi.restoreAllMocks();
    await directory.close();
    await intake.close();
    await fs.promises.rm(root, { recursive: true, force: true });
  }
});
