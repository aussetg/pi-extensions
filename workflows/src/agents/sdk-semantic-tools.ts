import type {
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { defineTool } from "./tool-definition.js";
import type { JsonValue } from "../types.js";
import { stableJson } from "../utils/stable-json.js";
import type { AgentExecutionRequest } from "./executor.js";
import type { AgentWorkerProtocol } from "./sdk-protocol.js";
import {
  WEB_FETCH_PARAMETERS,
  WEB_SEARCH_PARAMETERS,
} from "./sdk-semantic-tool-descriptors.js";

/** Exact custom tools used by the isolated SDK worker. */
export function createSdkSemanticTools(
  protocol: AgentWorkerProtocol,
  request: AgentExecutionRequest,
): ToolDefinition[] {
  const requested = new Set(request.tools.map((tool) => tool.name));
  const tools: ToolDefinition[] = [];
  if (requested.has("web_search")) {
    tools.push(mediatedTool(
      "web_search",
      "Web Search",
      "Search the web through the coordinator's bounded mediated network service.",
      WEB_SEARCH_PARAMETERS,
      protocol,
    ));
  }
  if (requested.has("web_fetch")) {
    tools.push(mediatedTool(
      "web_fetch",
      "Web Fetch",
      "Fetch one HTTPS source through the coordinator's bounded mediated network service.",
      WEB_FETCH_PARAMETERS,
      protocol,
    ));
  }
  return tools;
}

function mediatedTool(
  name: "web_search" | "web_fetch",
  label: string,
  description: string,
  parameters: any,
  protocol: AgentWorkerProtocol,
): ToolDefinition {
  return defineTool({
    name,
    label,
    description,
    parameters,
    executionMode: "sequential",
    async execute(toolCallId, params) {
      const response = await protocol.request(name, toolCallId, json(params));
      return {
        content: [{ type: "text", text: bounded(stableJson(response), 64_000) }],
        details: { response },
      };
    },
  });
}

function json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function bounded(value: string, maximum: number): string {
  return Array.from(value).slice(0, maximum).join("");
}
