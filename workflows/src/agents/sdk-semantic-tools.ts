import type {
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { defineTool } from "./tool-definition.js";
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
  const builtin = sdkMediatedFilesystemDefinitions();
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

export function sdkMediatedFilesystemDefinitions():
Map<string, ToolDefinition<any, any, any>> {
  const replaceEdit = Type.Object({
    oldText: Type.String({
      description:
        "Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.",
    }),
    newText: Type.String({
      description: "Replacement text for this targeted edit.",
    }),
  }, {});
  const definitions: Array<[string, string, string, any]> = [
    ["read", "Read", "Read a text or image file.", Type.Object({
      path: Type.String({
        description: "Path to the file to read (relative or absolute)",
      }),
      offset: Type.Optional(Type.Number({
        description: "Line number to start reading from (1-indexed)",
      })),
      limit: Type.Optional(Type.Number({
        description: "Maximum number of lines to read",
      })),
    })],
    ["grep", "Grep", "Search workspace file contents.", Type.Object({
      pattern: Type.String({
        description: "Search pattern (regex or literal string)",
      }),
      path: Type.Optional(Type.String({
        description: "Directory or file to search (default: current directory)",
      })),
      glob: Type.Optional(Type.String({
        description:
          "Filter files by glob pattern, e.g. '*.ts' or '**/*.spec.ts'",
      })),
      ignoreCase: Type.Optional(Type.Boolean({
        description: "Case-insensitive search (default: false)",
      })),
      literal: Type.Optional(Type.Boolean({
        description: "Treat pattern as literal string instead of regex (default: false)",
      })),
      context: Type.Optional(Type.Number({
        description: "Number of lines to show before and after each match (default: 0)",
      })),
      limit: Type.Optional(Type.Number({
        description: "Maximum number of matches to return (default: 100)",
      })),
    })],
    ["find", "Find", "Find workspace paths by glob.", Type.Object({
      pattern: Type.String({
        description:
          "Glob pattern to match files, e.g. '*.ts', '**/*.json', or 'src/**/*.spec.ts'",
      }),
      path: Type.Optional(Type.String({
        description: "Directory to search in (default: current directory)",
      })),
      limit: Type.Optional(Type.Number({
        description: "Maximum number of results (default: 1000)",
      })),
    })],
    ["ls", "List", "List one workspace directory.", Type.Object({
      path: Type.Optional(Type.String({
        description: "Directory to list (default: current directory)",
      })),
      limit: Type.Optional(Type.Number({
        description: "Maximum number of entries to return (default: 500)",
      })),
    })],
    ["edit", "Edit", "Replace exact text in one proposal file.", Type.Object({
      path: Type.String({
        description: "Path to the file to edit (relative or absolute)",
      }),
      edits: Type.Array(replaceEdit, {
        description:
          "One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
      }),
    }, {})],
    ["write", "Write", "Write one proposal file.", Type.Object({
      path: Type.String({
        description: "Path to the file to write (relative or absolute)",
      }),
      content: Type.String({
        description: "Content to write to the file",
      }),
    })],
  ];
  return new Map(definitions.map(([name, label, description, parameters]) => [
    name,
    defineTool({
      name,
      label,
      description,
      parameters,
      async execute() {
        throw new Error("Mediated filesystem definition was not bound");
      },
    }),
  ]));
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
