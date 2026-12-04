export default {
  cacheDir: `${process.env.TMPDIR}/shared-auth-vite`,
  test: { include: ["tests/lab/shared-auth.lab.ts"], fileParallelism: false, testTimeout: 30000 },
};
