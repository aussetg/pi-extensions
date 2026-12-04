import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/lab/store-directory.lab.ts", "tests/lab/storage-admission.lab.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
  },
});
