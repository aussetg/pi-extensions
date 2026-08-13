import { normalizeCommandProfile, type CommandProfileSnapshot } from "../commands/profiles.js";
import { stableHash } from "../utils/hashes.js";
import type {
  VerificationCommandProfile,
} from "./profiles.js";

/** The command profile actually executed for one verification gate. */
export function verificationCommandProfile(
  verificationProfileId: string,
  gate: "tests" | "diagnostics",
  command: VerificationCommandProfile,
  effect: "read-only" | "temporary" = "read-only",
): CommandProfileSnapshot {
  const definition = normalizeCommandProfile({
    name: `verify-${gate}-${command.id}`.slice(0, 64),
    description: `Pinned ${gate} gate from ${verificationProfileId}`,
    argv: command.argv,
    ...(command.env ? { env: command.env } : {}),
    timeoutMs: command.timeoutMs,
    outputLimitBytes: 8 * 1024 * 1024,
    effects: [effect],
  });
  const hash = stableHash({ namespace: "builtin", definition });
  return {
    ...definition,
    id: `builtin:${definition.name}`,
    namespace: "builtin",
    path: `<builtin:verification:${verificationProfileId}:${gate}:${command.id}>`,
    hash,
  };
}
