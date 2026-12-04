import { deepFreezeJson } from "../definition/canonical-json.js";
import type { JsonValue } from "../types.js";
import {
  PROPOSAL_PHYSICAL_LIMITS,
} from "./settlement-contract.js";
import { WORKFLOW_STORAGE_POLICY } from "../workspaces/storage-policy.js";

export const PROPOSAL_SETTLEMENT_LIMITS = deepFreezeJson({
  maximumObjectsPerStore: 4_096,
  maximumAccountingEntriesPerObject:
    PROPOSAL_PHYSICAL_LIMITS.path.maximumCuratedPaths,
  maximumAccountingLogicalBytesPerObject:
    PROPOSAL_PHYSICAL_LIMITS.retention.maximumRetainedBytesPerProject,
  minimumFreeBytesForSettlement:
    WORKFLOW_STORAGE_POLICY.filesystem.emergencyReserveBytes,
  maximumRetentionRows: 1_024,
} as unknown as JsonValue) as unknown as {
  readonly maximumObjectsPerStore: 4_096;
  readonly maximumAccountingEntriesPerObject: number;
  readonly maximumAccountingLogicalBytesPerObject: number;
  readonly minimumFreeBytesForSettlement: number;
  readonly maximumRetentionRows: 1_024;
};
