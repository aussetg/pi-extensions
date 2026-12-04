import {
  createBashTool, createEditTool, createFindTool, createGrepTool, createLsTool, createReadTool, createWriteTool,
} from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { sdkAgentWorkerDescriptor } from "../src/agents/sdk-descriptor.js";
import { stableHash } from "../src/utils/hashes.js";

/** A Pi SDK bump that changes a built-in schema fails here, not inside a sandboxed worker. */
it("pins built-in tool schema hashes to the bundled Pi SDK", () => {
  const sdk = [createReadTool, createBashTool, createGrepTool, createFindTool, createLsTool, createEditTool, createWriteTool]
    .map(create => create("/"));
  const pinned = new Map(sdkAgentWorkerDescriptor().toolCatalog.map(tool => [tool.name, tool.schemaHash]));
  expect(Object.fromEntries(sdk.map(tool => [tool.name, pinned.get(tool.name)])))
    .toEqual(Object.fromEntries(sdk.map(tool => [tool.name, stableHash(tool.parameters).slice(7)])));
});
