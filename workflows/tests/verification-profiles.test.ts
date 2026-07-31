import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { VerificationProfileRegistry } from "../src/verification/profiles.js";
import { discoverVerificationPackageRoots } from "../src/verification/package-resources.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory =>
    fs.promises.rm(directory, { recursive: true, force: true })));
});

describe("verification profile discovery", () => {
  it("discovers the nearest nested package from the launch cwd", async () => {
    const root = await temporary("verification-project-");
    await fs.promises.mkdir(path.join(root, ".git"));
    const nested = path.join(root, "packages", "app");
    await fs.promises.mkdir(nested, { recursive: true });
    await fs.promises.writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "workspace-root",
      scripts: {},
    }));
    await fs.promises.writeFile(path.join(nested, "package.json"), JSON.stringify({
      name: "app",
      scripts: {
        test: "vitest run",
        typecheck: "tsc --noEmit",
      },
    }));

    const registry = new VerificationProfileRegistry();
    await registry.refresh(nested, {
      includeProject: false,
      userDir: path.join(root, "missing"),
    });

    const profile = registry.resolve("builtin:coding");
    expect(profile.tests).toEqual([expect.objectContaining({
      id: "tests",
      argv: ["/usr/bin/npm", "test"],
    })]);
    expect(profile.diagnostics).toEqual([expect.objectContaining({
      id: "typecheck",
      argv: ["/usr/bin/npm", "run", "typecheck"],
    })]);
  });

  it("still fails closed when the nearest package lacks a mandatory gate", async () => {
    const root = await temporary("verification-project-");
    await fs.promises.mkdir(path.join(root, ".git"));
    const nested = path.join(root, "packages", "app");
    await fs.promises.mkdir(nested, { recursive: true });
    await fs.promises.writeFile(path.join(nested, "package.json"), JSON.stringify({
      name: "app",
      scripts: { test: "vitest run" },
    }));

    const registry = new VerificationProfileRegistry();
    await registry.refresh(nested, {
      includeProject: false,
      userDir: path.join(root, "missing"),
    });

    expect(() => registry.resolve("builtin:coding"))
      .toThrow("Unknown verification profile builtin:coding");
  });

  it("loads package-declared verification profiles in package scope", async () => {
    const root = await temporary("verification-package-");
    const profiles = path.join(root, "verification-profiles");
    await fs.promises.mkdir(profiles);
    await fs.promises.writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "verification-package",
      pi: {
        verifications: ["verification-profiles"],
      },
    }));
    await fs.promises.writeFile(
      path.join(profiles, "audit.json"),
      JSON.stringify(profile("audit")),
    );

    const registry = new VerificationProfileRegistry();
    await registry.refresh(root, {
      builtins: [],
      includeProject: false,
      userDir: path.join(root, "missing"),
      packageRoots: [{ namespace: "user", path: root }],
    });

    expect(registry.resolve("user:audit")).toEqual(expect.objectContaining({
      id: "user:audit",
      path: path.join(profiles, "audit.json"),
    }));
  });

  it("derives package roots from Pi's normal extension discovery", async () => {
    const root = await temporary("verification-project-");
    const agentDir = await temporary("verification-agent-");
    const packageRoot = path.join(agentDir, "extensions", "checks");
    await fs.promises.mkdir(packageRoot, { recursive: true });
    await fs.promises.writeFile(path.join(packageRoot, "index.ts"), "export default () => {};\n");
    await fs.promises.writeFile(path.join(packageRoot, "package.json"), JSON.stringify({
      name: "checks",
      pi: {
        extensions: ["index.ts"],
        verifications: ["verifications"],
      },
    }));

    const roots = await discoverVerificationPackageRoots(root, {
      includeProject: false,
      agentDir,
    });

    expect(roots).toContainEqual({
      namespace: "user",
      path: await fs.promises.realpath(packageRoot),
    });
  });
});

function profile(name: string): Record<string, unknown> {
  return {
    name,
    description: `${name} verification`,
    tests: { notApplicable: "No test gate" },
    diagnostics: { notApplicable: "No diagnostics gate" },
    diffInspection: {
      requireChanges: true,
      maximumChangedPaths: 64,
      maximumFileBytes: 1_048_576,
      forbidSecrets: true,
      paths: "all-semantic-project-paths",
    },
    adversarialReview: { notApplicable: "No model review" },
  };
}

async function temporary(prefix: string): Promise<string> {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}
