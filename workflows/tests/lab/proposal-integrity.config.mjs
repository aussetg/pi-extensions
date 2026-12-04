export default {
  cacheDir: `${process.env.TMPDIR}/proposal-integrity-vite`,
  test: { include: ["tests/lab/proposal-integrity.lab.ts"],
    fileParallelism: false, testTimeout: 300000 },
};
