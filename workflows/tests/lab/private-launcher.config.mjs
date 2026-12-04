export default {
  cacheDir: `${process.env.TMPDIR}/private-launcher-vite`,
  test: { include: ["tests/lab/private-launcher.lab.ts", "tests/lab/host-inference.lab.ts"],
    fileParallelism: false, testTimeout: 120000 },
};
