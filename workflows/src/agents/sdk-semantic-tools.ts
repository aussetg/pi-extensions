import {
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  defineTool,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { JsonValue } from "../types.js";
import { stableJson } from "../utils/stable-json.js";
import type { AgentExecutionRequest } from "./executor.js";
import type { AgentWorkerProtocol } from "./sdk-protocol.js";
import {
  DELETE_FILE_PARAMETERS,
  WEB_FETCH_PARAMETERS,
  WEB_SEARCH_PARAMETERS,
  WORKSPACE_COMMAND_PARAMETERS,
} from "./sdk-semantic-tool-descriptors.js";
import {
  PROPOSAL_CURATION_TOOL_SCHEMAS,
} from "./proposal-curation-tools.js";
import {
  PROPOSAL_VERIFICATION_TOOL_PARAMETERS,
} from "./proposal-verification-tools.js";
import {
  PROPOSAL_VERIFICATION_MODEL_TOOL_BY_DISPOSITION,
} from "../proposals/verification-policy.js";
import type { AgentProtocolToolName } from "../runtime/durable-types.js";

/** Exact custom tools used by the isolated SDK worker. */
export function createSdkSemanticTools(
  protocol: AgentWorkerProtocol,
  request: AgentExecutionRequest,
): ToolDefinition[] {
  const requested = new Set(request.tools.map((tool) => tool.name));
  const tools: ToolDefinition[] = [];
  const builtin = new Map<string, ToolDefinition<any, any, any>>([
    ["read", createReadToolDefinition(request.workspace.cwd)],
    ["grep", createGrepToolDefinition(request.workspace.cwd)],
    ["find", createFindToolDefinition(request.workspace.cwd)],
    ["ls", createLsToolDefinition(request.workspace.cwd)],
    ["edit", createEditToolDefinition(request.workspace.cwd)],
    ["write", createWriteToolDefinition(request.workspace.cwd)],
  ]);
  for (const [name, definition] of builtin) {
    if (requested.has(name)) {
      tools.push(mediatedDefinition(definition, protocol));
    }
  }
  if (requested.has("delete_file")) {
    if (request.workspace.mode !== "proposal") {
      throw new Error("delete_file requires a mutable proposal workspace");
    }
    tools.push(defineTool({
      name: "delete_file",
      label: "Delete File",
      description: "Durably delete one proposal regular file or symbolic link through the coordinator.",
      parameters: DELETE_FILE_PARAMETERS,
      executionMode: "sequential",
      async execute(toolCallId, params) {
        return toolResult(await protocol.request(
          "delete_file",
          toolCallId,
          json(params),
        ));
      },
    }));
  }
  if (requested.has("workspace_command")) {
    tools.push(mediatedTool(
      "workspace_command",
      "Workspace Command",
      "Run one argv-only command in a disposable workspace overlay with no network namespace.",
      WORKSPACE_COMMAND_PARAMETERS,
      protocol,
    ));
  }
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
  const proposalSchemas = {
    ...PROPOSAL_CURATION_TOOL_SCHEMAS,
    ...Object.fromEntries(
      Object.values(PROPOSAL_VERIFICATION_MODEL_TOOL_BY_DISPOSITION).map(
        name => [name, PROPOSAL_VERIFICATION_TOOL_PARAMETERS],
      ),
    ),
  } as Record<string, any>;
  for (const [name, parameters] of Object.entries(proposalSchemas)) {
    if (!requested.has(name)) continue;
    tools.push(defineTool({
      name,
      label: proposalToolLabel(name),
      description:
        "Execute one coordinator-authorized durable proposal operation.",
      parameters,
      executionMode: "sequential",
      async execute(toolCallId, params) {
        return toolResult(await protocol.request(
          name as AgentProtocolToolName,
          toolCallId,
          json(params),
        ));
      },
    }));
  }
  return tools;
}

function mediatedDefinition(
  definition: ToolDefinition<any, any, any>,
  protocol: AgentWorkerProtocol,
): ToolDefinition<any, any, any> {
  return {
    ...definition,
    executionMode: "sequential",
    async execute(toolCallId, params) {
      return toolResult(await protocol.request(
        definition.name as "read" | "grep" | "find" | "ls" | "edit" | "write",
        toolCallId,
        json(params),
      ));
    },
  };
}

function mediatedTool(
  name: "workspace_command" | "web_search" | "web_fetch",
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

function toolResult(value: JsonValue): any {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Mediated filesystem tool returned an invalid result");
  }
  return value;
}

function bounded(value: string, maximum: number): string {
  return Array.from(value).slice(0, maximum).join("");
}

function proposalToolLabel(name: string): string {
  return name.split("_").map(component =>
    component ? component[0]!.toUpperCase() + component.slice(1) : component
  ).join(" ");
}
