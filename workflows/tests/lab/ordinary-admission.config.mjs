import { defineConfig } from "vitest/config";
export default defineConfig({
  test: { include: ["tests/lab/ordinary-admission.lab.ts", "tests/lab/ordinary-workspace.lab.ts"], fileParallelism: false, testTimeout: 30_000 },
});
