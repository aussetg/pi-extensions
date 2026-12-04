// Runs either in the pinned Node SDK or as an explicit extension in standalone
// Pi. No agent, provider request or actual credential is used.
import fs from "node:fs";
import path from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

async function main() {
  const { PI_AUTH_TEST_ROOT: root, PI_AUTH_TEST_ROLE: role, PI_AUTH_TEST_ACTION: action,
    PI_AUTH_TEST_PROVIDER: provider } = process.env;
  if (!root?.startsWith("/") || !["a", "b"].includes(role) || !["modify", "delete"].includes(action)
    || !["openai", "anthropic"].includes(provider)) throw Error("Invalid isolated auth test");
  const deadline = Date.now() + 15000;
  const mark = name => fs.writeFileSync(path.join(root, `${role}-${name}`), "", { flag: "wx" });
  async function wait(name) {
    while (!fs.existsSync(path.join(root, name))) {
      if (Date.now() > deadline) throw Error("Auth barrier deadline");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  const runtime = await ModelRuntime.create({
    authPath: path.join(root, "auth.json"), modelsPath: null,
    modelsStorePath: path.join(root, `${role}-models-store.json`), allowModelNetwork: false,
  });
  mark("ready");
  await wait(`${role}-go`);
  mark("requested");
  if (action === "delete") {
    // Actual public logout, not a modeled file deletion.
    await runtime.logout(provider);
  } else {
    // Inspect the actual SDK-owned CredentialStore to place a deterministic
    // barrier *inside* its read/modify/write transaction. This is a test of
    // the installed implementation, not a proposed extension API.
    await runtime.credentials.modify(provider, async current => {
      mark("entered");
      fs.writeFileSync(path.join(root, `${role}-prior.json`), JSON.stringify(current));
      await wait(`${role}-release`);
      return current?.type === "oauth"
        ? { ...current, access: `synthetic-${role}-access`, refresh: `synthetic-${role}-refresh`, expires: 9999999999999 }
        : { type: "api_key", key: `synthetic-${role}-login` };
    });
  }
  mark("done");
}

export default async function () {
  try { await main(); process.exit(0); }
  catch { process.stderr.write("Isolated shared-auth test failed\n"); process.exit(1); }
}
if (!process.versions.bun) await main();
