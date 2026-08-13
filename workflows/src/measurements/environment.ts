import os from "node:os";
import {
  normalizeCommandProfile,
  type CommandProfileSnapshot,
} from "../commands/profiles.js";
import { canonicalJsonObject, deepFreezeJson } from "../definition/canonical-json.js";
import { DEFINITION_LIMITS } from "../definition/limits.js";
import type { JsonObject } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import type { MeasurementProfileSnapshot } from "./profiles.js";

export interface MeasurementEnvironmentDescriptor {
  id: string;
}

export interface MeasurementEnvironmentContext {
  profile: MeasurementProfileSnapshot;
  workspaceAuthorityHash: string;
  commandHash: string;
}

export interface MeasurementEnvironmentFingerprint {
  data: JsonObject;
  hash: string;
}

export interface MeasurementEnvironmentProvider {
  describe(): MeasurementEnvironmentDescriptor;
  capture(context: MeasurementEnvironmentContext): Promise<MeasurementEnvironmentFingerprint>;
}

const HOST_ENVIRONMENT_DESCRIPTOR: MeasurementEnvironmentDescriptor = Object.freeze({
  id: "linux-host",
});

/** Stable comparison identity only. Ambient load, PSI, free memory, and time are sample diagnostics. */
export class HostMeasurementEnvironmentProvider implements MeasurementEnvironmentProvider {
  describe(): MeasurementEnvironmentDescriptor {
    return structuredClone(HOST_ENVIRONMENT_DESCRIPTOR);
  }

  async capture(_context: MeasurementEnvironmentContext): Promise<MeasurementEnvironmentFingerprint> {
    const cpuModels = [...new Set(os.cpus().map((cpu) => cpu.model.trim()))].sort();
    const data = canonicalJsonObject({
      platform: process.platform,
      arch: process.arch,
      kernel: os.release(),
      cpuModels,
      cpuCount: os.cpus().length,
      totalMemory: os.totalmem(),
      endianness: os.endianness(),
      nodeVersion: process.version,
    }, environmentLimits());
    return deepFreezeJson({ data, hash: stableHash(data) } as unknown as JsonObject) as unknown as MeasurementEnvironmentFingerprint;
  }
}

/** The command profile actually executed for one pinned measurement profile. */
export function measurementCommandProfile(
  profile: MeasurementProfileSnapshot,
): CommandProfileSnapshot {
  const definition = normalizeCommandProfile({
    name: `measure-${profile.name}`.slice(0, 64),
    description: `Pinned evaluator ${profile.id}`,
    argv: profile.argv,
    ...(profile.env ? { env: profile.env } : {}),
    timeoutMs: profile.timeoutMs,
    outputLimitBytes: 8 * 1024 * 1024,
    effects: ["read-only"],
  });
  return {
    ...definition,
    id: `builtin:${definition.name}`,
    namespace: "builtin",
    path: `<builtin:measurement:${profile.id}>`,
    hash: stableHash({ namespace: "builtin", definition }),
  };
}

function environmentLimits() {
  return {
    maxBytes: 64 * 1024,
    maxDepth: 12,
    maxNodes: 1_024,
    maxStringScalars: DEFINITION_LIMITS.invocationStringScalars,
  };
}
