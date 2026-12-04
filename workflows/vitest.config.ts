import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";

const temporaryRoot = path.join(os.tmpdir(), "pi-workflows-vitest");
fs.mkdirSync(temporaryRoot, { recursive: true });

export default defineConfig({
  test: {
    include: ["tests/**/*.test.{ts,mjs}"],
    env: { TMPDIR: temporaryRoot },
  },
});
