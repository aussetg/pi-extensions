/** Closed, credential-free metadata only. Never copy exception messages,
 * URLs, headers, payloads, tool arguments or credentials into a diagnostic. */
const STAGES = ["admission", "authentication", "model-runtime", "model-catalog", "preparation",
  "provider-request", "provider-response", "budget", "journal", "transport", "worker-validation"] as const;
const CODES = ["failed", "refused", "cancelled", "timeout", "request-limit", "cost-limit",
  "consecutive-failures", "replay-refused", "incomplete-reservation", "overlap", "http-error",
  "network-error", "stream-error", "invalid-response", "invalid-usage", "transport-refused",
  "model-drift", "journal-failed", "finish-work-batch"] as const;
const SYSTEM_CODES = new Set(["ENOENT", "EACCES", "EPERM", "EROFS", "ENOSPC", "EDQUOT", "EIO",
  "EMFILE", "ENFILE", "EBUSY", "EEXIST", "ETIMEDOUT", "ECONNREFUSED", "ECONNRESET", "EPIPE",
  "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET"]);
const PROVIDER_CODES = new Set(["server_error", "internal_error", "rate_limit_exceeded", "usage_limit_reached",
  "usage_not_included", "insufficient_quota", "invalid_request_error", "invalid_prompt",
  "context_length_exceeded", "model_not_found", "unsupported_value", "authentication_error", "permission_denied"]);
const FORMAT = "pi-workflow-inference-failure";

export type InferenceFailureStage = typeof STAGES[number];
export type InferenceFailureCode = typeof CODES[number];
export interface InferenceDiagnostic {
  format: typeof FORMAT;
  stage: InferenceFailureStage;
  code: InferenceFailureCode;
  httpStatus?: number;
  systemCode?: string;
  providerCode?: string;
  requestOrdinal?: number;
}

/** Validate a wire record as a whole; never silently strip forged fields. */
export function readInferenceDiagnostic(value: unknown): InferenceDiagnostic | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !["format", "stage", "code", "httpStatus", "systemCode", "providerCode", "requestOrdinal"].includes(key))
    || record.format !== FORMAT || !STAGES.includes(record.stage as InferenceFailureStage)
    || !CODES.includes(record.code as InferenceFailureCode)
    || (Object.hasOwn(record, "httpStatus") && (!Number.isInteger(record.httpStatus) || Number(record.httpStatus) < 100 || Number(record.httpStatus) > 599))
    || (Object.hasOwn(record, "systemCode") && !SYSTEM_CODES.has(record.systemCode as string))
    || (Object.hasOwn(record, "providerCode") && !PROVIDER_CODES.has(record.providerCode as string))
    || (Object.hasOwn(record, "requestOrdinal") && (!Number.isSafeInteger(record.requestOrdinal)
      || Number(record.requestOrdinal) < 1 || Number(record.requestOrdinal) > 1_000_019))) return undefined;
  return structuredClone(record) as unknown as InferenceDiagnostic;
}

export function formatInferenceDiagnostic(value: InferenceDiagnostic): string {
  const detail = [value.httpStatus === undefined ? "" : `HTTP ${value.httpStatus}`, value.systemCode,
    value.providerCode, value.requestOrdinal === undefined ? "" : `request ${value.requestOrdinal}`].filter(Boolean);
  const label = value.code === "finish-work-batch" ? "finish_work must be the sole tool call in a successful tool response"
    : value.code.replaceAll("-", " ");
  return `Inference failed [${value.stage}/${value.code}]: ${label}${detail.length ? ` (${detail.join(", ")})` : ""}`;
}

/** No raw cause is attached: incidental Error inspection must remain safe. */
export class InferenceFailure extends Error {
  readonly diagnostic: Readonly<InferenceDiagnostic>;
  constructor(value: Omit<InferenceDiagnostic, "format"> | InferenceDiagnostic) {
    const diagnostic = readInferenceDiagnostic({ ...value, format: FORMAT });
    if (!diagnostic) throw new TypeError("Invalid inference diagnostic");
    super(formatInferenceDiagnostic(diagnostic));
    this.name = "InferenceFailure";
    this.diagnostic = Object.freeze(diagnostic);
  }
}

export function inferenceProviderCode(value: unknown): string | undefined {
  return typeof value === "string" && PROVIDER_CODES.has(value) ? value : undefined;
}

export function inferenceFailure(stage: InferenceFailureStage, code: InferenceFailureCode, error?: unknown,
  extra: Pick<InferenceDiagnostic, "httpStatus" | "providerCode" | "requestOrdinal"> = {}): InferenceFailure {
  if (error instanceof InferenceFailure) return new InferenceFailure({ ...error.diagnostic, ...extra });
  let current = error;
  let systemCode: string | undefined;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    const item = current as { code?: unknown; cause?: unknown };
    if (typeof item.code === "string" && SYSTEM_CODES.has(item.code)) { systemCode = item.code; break; }
    current = item.cause;
  }
  return new InferenceFailure({ stage, code, ...(systemCode ? { systemCode } : {}), ...extra });
}

/** Same metadata goes to the durable journal and the worker's opaque reply. */
export function inferenceFailureReply(error: unknown, requestOrdinal: number, stage: InferenceFailureStage) {
  const failure = inferenceFailure(stage, "failed", error, { requestOrdinal });
  return { error: failure.message, diagnostic: failure.diagnostic };
}
