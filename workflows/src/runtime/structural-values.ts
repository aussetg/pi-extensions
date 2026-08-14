import { canonicalJsonValue } from "../definition/canonical-json.js";
import { DEFINITION_LIMITS } from "../definition/limits.js";
import type { JsonValue } from "../types.js";

/** Structured lane values are plain bounded JSON. Effect evidence stays runtime-owned. */
export class WorkflowStructuralValueCodec {
  encode(value: unknown): JsonValue {
    return canonicalJsonValue(value, {
      maxBytes: DEFINITION_LIMITS.structuralValueBytes,
      maxDepth: DEFINITION_LIMITS.structuralValueDepth,
      maxNodes: DEFINITION_LIMITS.structuralValueNodes,
      maxStringScalars: DEFINITION_LIMITS.structuralStringScalars,
    });
  }

  decode(value: JsonValue): unknown {
    return structuredClone(value);
  }
}
