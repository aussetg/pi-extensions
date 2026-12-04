import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["tests/lab/workspace-intake.lab.ts"],
    fileParallelism: false,
    testTimeout: 30000,
  },
});
