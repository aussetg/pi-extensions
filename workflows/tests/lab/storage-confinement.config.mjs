export default {
  cacheDir: `${process.env.TMPDIR}/storage-confinement-vite`,
  test: { include: ["tests/lab/storage-confinement.lab.ts"],
    fileParallelism: false, testTimeout: 120000 },
};
