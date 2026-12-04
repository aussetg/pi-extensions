import type { JsonValue } from "../types.js";
import type { AgentWebMediator } from "./web-mediator.js";

const KAGI_API_ROOT = "https://kagi.com/api/v1";
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export interface KagiWebMediatorOptions {
  apiKey?: string;
  /** Trusted host configuration only; localhost is for isolated lab fixtures. */
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

/** Small coordinator-side Kagi Search client; the key never enters semantic identity. */
export class KagiWebMediator implements AgentWebMediator {
  private readonly apiKey: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly baseUrl: string;

  constructor(options: KagiWebMediatorOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.PI_WORKFLOW_KAGI_API_KEY ?? process.env.KAGI_API_KEY ?? "";
    if (!this.apiKey || /[\u0000-\u001f\u007f]/.test(this.apiKey) || this.apiKey.length > 4_096) {
      throw new Error("Kagi mediated research requires a valid KAGI_API_KEY");
    }
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.baseUrl = options.baseUrl ?? KAGI_API_ROOT;
    const url = new URL(this.baseUrl);
    if (url.username || url.password || url.search || url.hash
      || (this.baseUrl !== KAGI_API_ROOT && !(url.protocol === "http:"
        && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
        && url.pathname === "/api/v1"))) throw new Error("Unsafe Kagi endpoint");
    this.timeoutMs = options.timeoutMs ?? 15_000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1_000 || this.timeoutMs > 60_000) {
      throw new TypeError("Kagi mediator timeout is invalid");
    }
  }

  async search(input: { query: string; maxResults: number }, signal: AbortSignal): Promise<JsonValue> {
    const response = await this.request("/search", {
      query: input.query,
      workflow: "search",
      format: "json",
      limit: input.maxResults,
      timeout: Math.min(4, this.timeoutMs / 1_000),
    }, signal);
    const envelope = record(response, "Kagi search response");
    const payload = envelope.data;
    const data = Array.isArray(payload)
      ? payload
      : array(record(payload, "Kagi search data").search, "Kagi search results");
    return {
      results: data.slice(0, input.maxResults).flatMap((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
        const result = entry as Record<string, unknown>;
        if (typeof result.url !== "string" || typeof result.title !== "string") return [];
        return [{
          title: bounded(result.title, 2_000),
          url: bounded(result.url, 8_192),
          ...(typeof result.snippet === "string" ? { snippet: bounded(result.snippet, 8_000) } : {}),
          ...(typeof result.time === "string" ? { publishedAt: bounded(result.time, 128) } : {}),
        }];
      }),
    } as unknown as JsonValue;
  }

  private async request(endpoint: "/search", body: unknown, signal: AbortSignal): Promise<unknown> {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]);
    const response = await this.fetchImpl(`${this.baseUrl}${endpoint}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: requestSignal,
      redirect: "error",
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Kagi API returned no body");
    const chunks: Uint8Array[] = [];
    let size = 0;
    const cancel = () => { void reader.cancel().catch(() => {}); };
    requestSignal.addEventListener("abort", cancel, { once: true });
    try {
      for (;;) {
        requestSignal.throwIfAborted();
        const part = await reader.read();
        requestSignal.throwIfAborted();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > MAX_RESPONSE_BYTES) throw new Error("Kagi API response exceeded its bound");
        chunks.push(part.value);
      }
    } catch (error) { await reader.cancel().catch(() => {}); throw error; }
    finally {
      requestSignal.removeEventListener("abort", cancel);
      reader.releaseLock();
    }
    const bytes = Buffer.concat(chunks);
    let value: unknown;
    try { value = JSON.parse(bytes.toString("utf8")); }
    catch { throw new Error(`Kagi API returned non-JSON status ${response.status}`); }
    if (!response.ok) {
      throw new Error(`Kagi API returned status ${response.status}`);
    }
    return value;
  }
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} is invalid`);
  return value as Record<string, unknown>;
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} is invalid`);
  return value;
}

function bounded(value: string, scalars: number): string {
  return Array.from(value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "�")).slice(0, scalars).join("");
}
