import fs from "node:fs";
import { publishTerminalEvidenceFile, type TerminalEvidenceVisibility } from "../../src/runtime/terminal-evidence-files.js";
import { sha256 } from "../../src/utils/hashes.js";

const [target, visibility, boundary] = process.argv.slice(2);
if (!target || !["private", "source", "presentation"].includes(visibility!)) throw new Error("Invalid lab publication arguments");
const content = Buffer.alloc(2 * 1024 * 1024, 0x5a);
async function* chunks() {
  for (let offset = 0; offset < content.length; offset += 4096) yield content.subarray(offset, offset + 4096);
}
if (boundary === "file-limit") process.on("SIGXFSZ", () => {});
await publishTerminalEvidenceFile({
  target, visibility: visibility as TerminalEvidenceVisibility,
  content: chunks(), bytes: content.length, hash: sha256(content),
  onStage(stage) {
    if (stage === boundary) {
      fs.writeSync(1, `${stage}\n`);
      process.kill(process.pid, "SIGKILL");
    }
  },
});
