import fs from "node:fs";
import path from "node:path";
import type { Credential } from "@earendil-works/pi-ai";
import { stableJson } from "../utils/stable-json.js";
import { sha256 } from "../utils/hashes.js";

const PROVIDER = /^[a-z][a-z0-9_-]{0,63}$/u;

/**
 * Read one stored provider credential without resolving API-key commands or
 * exposing any sibling provider. The caller keeps the returned value in memory.
 */
export async function readProviderCredential(
  agentDirInput: string,
  provider: string,
): Promise<Credential> {
  if (!PROVIDER.test(provider)) {
    throw new TypeError("Pinned model lacks a valid credential provider");
  }
  const agentDir = path.resolve(agentDirInput);
  const authPath = path.join(agentDir, "auth.json");
  const handle = await fs.promises.open(
    authPath,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  let source: string;
  try {
    const stat = await handle.stat();
    const expectedUid = process.geteuid?.();
    if (
      !stat.isFile()
      || stat.isSymbolicLink()
      || stat.nlink !== 1
      || stat.size < 2
      || stat.size > 64 * 1024
      || (expectedUid !== undefined
        && expectedUid !== 0
        && stat.uid !== expectedUid)
      || (stat.mode & 0o077) !== 0
    ) {
      throw new Error("Provider credential file is unsafe");
    }
    source = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
  const parsed = JSON.parse(source) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Provider credentials are invalid");
  }
  const credential = (parsed as Record<string, unknown>)[provider];
  if (!validCredential(credential)) {
    throw new Error(`No pinned credential for ${provider}`);
  }
  return structuredClone(credential);
}

export async function writeRefreshedProviderCredential(
  agentDirInput: string,
  provider: string,
  expected: Credential,
  replacement: Credential,
): Promise<void> {
  if (
    !PROVIDER.test(provider)
    || !validCredential(expected)
    || !validCredential(replacement)
    || expected.type !== "oauth"
    || replacement.type !== "oauth"
  ) {
    throw new TypeError("Provider credential refresh is invalid");
  }
  const agentDir = path.resolve(agentDirInput);
  await withCredentialFileLock(agentDir, async () => {
    await writeRefreshedProviderCredentialLocked(
      agentDir,
      provider,
      expected,
      replacement,
    );
  });
}

async function writeRefreshedProviderCredentialLocked(
  agentDir: string,
  provider: string,
  expected: Credential,
  replacement: Credential,
): Promise<void> {
  const authPath = path.join(agentDir, "auth.json");
  const sourceHandle = await fs.promises.open(
    authPath,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  let parsed: Record<string, unknown>;
  let mode: number;
  let owner: { uid: number; gid: number };
  try {
    const stat = await sourceHandle.stat();
    const expectedUid = process.geteuid?.();
    if (
      !stat.isFile()
      || stat.isSymbolicLink()
      || stat.nlink !== 1
      || stat.size < 2
      || stat.size > 64 * 1024
      || (expectedUid !== undefined
        && expectedUid !== 0
        && stat.uid !== expectedUid)
      || (stat.mode & 0o077) !== 0
    ) {
      throw new Error("Provider credential file is unsafe");
    }
    const value = JSON.parse(await sourceHandle.readFile("utf8")) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Provider credentials are invalid");
    }
    parsed = value as Record<string, unknown>;
    mode = stat.mode & 0o777;
    owner = { uid: stat.uid, gid: stat.gid };
  } finally {
    await sourceHandle.close();
  }
  if (stableJson(parsed[provider]) !== stableJson(expected)) {
    throw new Error("Provider credential changed before refresh commit");
  }
  const next = { ...parsed, [provider]: structuredClone(replacement) };
  const temporary = path.join(
    agentDir,
    `.auth.json.refresh-${process.pid}-${
      sha256(`${provider}\0${stableJson(expected)}`).slice(0, 16)
    }`,
  );
  await fs.promises.rm(temporary, { force: true });
  let published = false;
  try {
    const handle = await fs.promises.open(temporary, "wx", mode);
    try {
      await handle.writeFile(`${JSON.stringify(next, null, 2)}\n`, "utf8");
      if ((process.geteuid?.() ?? -1) === 0) {
        await handle.chown(owner.uid, owner.gid);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.promises.rename(temporary, authPath);
    published = true;
  } finally {
    if (!published) {
      await fs.promises.rm(temporary, { force: true })
        .catch(() => undefined);
    }
  }
  const directory = await fs.promises.open(agentDir, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function withCredentialFileLock<T>(
  agentDir: string,
  action: () => Promise<T>,
): Promise<T> {
  const lockPath = path.join(agentDir, ".auth.json.pi-workflow-lock");
  const deadline = Date.now() + 10_000;
  let handle: fs.promises.FileHandle | undefined;
  for (;;) {
    try {
      handle = await fs.promises.open(lockPath, "wx", 0o600);
      await handle.writeFile(`${process.pid}\n`, "utf8");
      await handle.sync();
      break;
    } catch (error) {
      await handle?.close().catch(() => undefined);
      handle = undefined;
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() >= deadline) {
        throw new Error("Provider credential refresh lock timed out");
      }
      const owner = await readLockOwner(lockPath);
      if (owner !== undefined && !processExists(owner)) {
        await fs.promises.rm(lockPath, { force: true });
        continue;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  const opened = await handle.stat();
  try {
    return await action();
  } finally {
    await handle.close();
    const current = await fs.promises.lstat(lockPath)
      .catch(() => undefined);
    if (current?.dev === opened.dev && current.ino === opened.ino) {
      await fs.promises.rm(lockPath, { force: true });
      const directory = await fs.promises.open(agentDir, "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    }
  }
}

async function readLockOwner(lockPath: string): Promise<number | undefined> {
  try {
    const source = await fs.promises.readFile(lockPath, "utf8");
    return /^[1-9][0-9]{0,9}\n$/u.test(source)
      ? Number(source.trim())
      : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function validCredential(value: unknown): value is Credential {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const credential = value as Record<string, unknown>;
  if (credential.type === "api_key") {
    return (
      Object.keys(credential).every(key =>
        key === "type" || key === "key" || key === "env")
      && (typeof credential.key === "string"
        || validEnvironment(credential.env))
      &&
      (credential.key === undefined
        || (
          typeof credential.key === "string"
          && credential.key.length >= 1
          && credential.key.length <= 16_384
          && !/[\u0000\r\n]/u.test(credential.key)
          && !credential.key.startsWith("!")
          && !credential.key.includes("$")
        ))
      && (
        credential.env === undefined
        || validEnvironment(credential.env)
      )
    );
  }
  return Object.keys(credential).every(key =>
    key === "type"
    || key === "access"
    || key === "refresh"
    || key === "expires"
    || key === "accountId")
    && credential.type === "oauth"
    && typeof credential.access === "string"
    && credential.access.length >= 1
    && credential.access.length <= 32_768
    && !/[\u0000\r\n]/u.test(credential.access)
    && typeof credential.refresh === "string"
    && credential.refresh.length >= 1
    && credential.refresh.length <= 32_768
    && !/[\u0000\r\n]/u.test(credential.refresh)
    && typeof credential.expires === "number"
    && Number.isSafeInteger(credential.expires)
    && credential.expires > 0
    && (
      credential.accountId === undefined
      || (
        typeof credential.accountId === "string"
        && credential.accountId.length >= 1
        && credential.accountId.length <= 1_024
        && !/[\u0000\r\n]/u.test(credential.accountId)
      )
    );
}

function validEnvironment(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const entries = Object.entries(value);
  return entries.length <= 32 && entries.every(([name, entry]) =>
    /^[A-Z_][A-Z0-9_]{0,127}$/u.test(name)
    && typeof entry === "string"
    && entry.length <= 16_384
    && !/[\u0000\r\n]/u.test(entry));
}
