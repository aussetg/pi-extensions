import type { JsonValue } from "../types.js";
import type {
  AgentMediatedToolCancellation,
  AgentMediatedToolExecutor,
  AgentMediatedToolRequest,
} from "./mediation.js";

export interface AgentWebMediator {
  search(
    input: { query: string; maxResults: number },
    signal: AbortSignal,
  ): Promise<JsonValue>;
}

/** The only coordinator-mediated agent effects are bounded network reads. */
export class HostAgentWebToolExecutor
implements AgentMediatedToolExecutor {
  constructor(private readonly web?: AgentWebMediator) {}

  async execute(request: AgentMediatedToolRequest): Promise<JsonValue> {
    request.signal.throwIfAborted();
    if (!this.web) {
      throw new Error(
        `${request.toolName} has no configured network mediator`,
      );
    }
    const payload = request.payload as Record<string, unknown>;
    if (request.toolName === "web_search") {
      return await this.web.search({
        query: String(payload.query),
        maxResults: typeof payload.maxResults === "number"
          ? payload.maxResults
          : 10,
      }, request.signal);
    }
    throw new Error(
      `${request.toolName} is not a mediated network effect`,
    );
  }

  async cancel(_request: AgentMediatedToolCancellation): Promise<void> {
    // Kagi requests consume the authenticated execution AbortSignal.
  }
}
