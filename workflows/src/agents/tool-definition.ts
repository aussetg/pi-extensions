import type {
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";

/** Type-preserving identity without loading Pi's interactive package root. */
export function defineTool<
  TParams extends TSchema,
  TDetails = unknown,
  TState = any,
>(
  tool: ToolDefinition<TParams, TDetails, TState>,
): ToolDefinition<TParams, TDetails, TState>
  & ToolDefinition<any, any, any> {
  return tool as ToolDefinition<TParams, TDetails, TState>
    & ToolDefinition<any, any, any>;
}
