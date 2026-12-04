import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { command } from "./release-io.mjs";

/** Inspect the existing managers only; never start a user manager to make an
 * offline update possible. A live or unreadable user bus is not absence. */
export async function readOfflineWorkflowUnits(execute = promisify(execFile)) {
  const options = { env: { PATH: "/usr/bin", LANG: "C" }, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 };
  const list = ["list-units", "--all", "--type=service,timer", "--plain", "--no-legend", "--no-pager"];
  const parse = output => output.split("\n").filter(line => line.trim()).map(line => line.trim().split(/\s+/u)[0]);
  const system = await execute("/usr/bin/systemctl", list, options);
  const manager = await execute("/usr/bin/systemctl", [
    "show", "user@1000.service", "--property=ActiveState", "--value",
  ], options);
  const state = manager.stdout.trim();
  if (!["active", "inactive", "failed"].includes(state)) {
    throw new Error("Offline update cannot inspect a transitioning storage user manager");
  }
  let bus = true;
  try { await fs.promises.lstat("/run/user/1000/bus"); }
  catch (error) { if (error.code === "ENOENT") bus = false; else throw error; }
  let user = [];
  if (state === "active" || bus) {
    const result = await execute("/usr/bin/setpriv", [
      "--reuid=1000", "--regid=1000", "--clear-groups", "--no-new-privs",
      "--bounding-set=-all", "--inh-caps=-all", "--ambient-caps=-all",
      "/usr/bin/systemctl", "--user", ...list,
    ], { ...options, env: { ...options.env, XDG_RUNTIME_DIR: "/run/user/1000",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" } });
    user = parse(result.stdout);
  }
  // Only system boundary services are exceptions. A similarly named user
  // service is still retained user authority and must refuse.
  if (user.some(unit => unit.startsWith("pi-workflow-"))) {
    throw new Error(`Resolve loaded user workflow owner or schedule before installation: ${user.find(unit => unit.startsWith("pi-workflow-"))}`);
  }
  return parse(system.stdout);
}

/** Handled replacement/activation failures always shut admission back down.
 * This is not a SIGKILL or power-loss recovery protocol. */
export async function withOfflineAdmission(work, stopAdmission) {
  try {
    await stopAdmission();
    return await work();
  } catch (error) {
    try { await stopAdmission(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "Offline replacement failed and admission shutdown failed"); }
    throw error;
  }
}

/** Deliberately conservative workstation update policy. Opaque, old, retired,
 * malformed and scheduled state all require explicit reconciliation/rebuild.
 * The installer never interprets an untrusted database as proof of absence. */
export async function assertEmptyOfflineAuthority({ bindingRoot, runRoot, scheduleRoot, units }) {
  for (const root of [bindingRoot, runRoot, scheduleRoot]) {
    let stat;
    try { stat = await fs.promises.lstat(root); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    const runMode = root === runRoot && stat.uid === 0 && stat.gid === 1000
      && (stat.mode & 0o7777) === 0o1770;
    const owner = root === bindingRoot ? stat.uid === process.geteuid() : [process.geteuid(), 1000].includes(stat.uid);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !owner
      || ((stat.mode & 0o022) && !runMode) || (await fs.promises.readdir(root)).length) {
      throw new Error(`Resolve retained workflow authority before installation: ${root}`);
    }
  }
  const boundary = new Set([
    "pi-workflow-physical-broker.service", "pi-workflow-privileged-launch.service",
  ]);
  for (const unit of units) {
    if (unit.startsWith("pi-workflow-") && !boundary.has(unit)) {
      throw new Error(`Resolve loaded workflow owner or schedule before installation: ${unit}`);
    }
  }
}

/** Same root directory lease used by private owners. Held through activation,
 * not just inspected once. Failure leaves an existing owner untouched. */
export async function holdOfflinePrivateIdentity(root = "/run/pi-workflow-entry-2000") {
  // Absence is not a lock: establish the same inode before another owner can
  // create it. Never unlink this directory at the end of an installation.
  await fs.promises.mkdir(root, { mode: 0o700 }).catch(error => {
    if (error.code !== "EEXIST") throw error;
  });
  const handle = await fs.promises.open(root,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (stat.uid !== process.geteuid() || stat.gid !== process.getegid() || (stat.mode & 0o7777) !== 0o700) {
      throw new Error("Offline private identity lost custody");
    }
    await command("/usr/bin/flock", ["--exclusive", "--nonblock", "3"], {
      stdio: ["ignore", "ignore", "ignore", handle.fd],
    });
    return handle;
  } catch (error) { await handle.close(); throw error; }
}
