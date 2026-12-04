export default {
  cacheDir: `${process.env.TMPDIR ?? "/tmp"}/terminal-publication-vite`,
  test: {
    include: ["tests/lab/terminal-publication.lab.ts", "tests/lab/private-result-publication.lab.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
  },
};
