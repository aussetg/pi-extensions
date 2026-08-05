import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  executeWorkspaceReadTool,
} from "../src/agents/workspace-read-tools.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root =>
    fs.promises.rm(root, { recursive: true, force: true })));
});

describe("coordinator workspace read tools", () => {
  it("provides bounded read, grep, find, and listing without Pi UI imports", async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "workflow-read-tools-"),
    );
    roots.push(root);
    await fs.promises.mkdir(path.join(root, "src"));
    await Promise.all([
      fs.promises.writeFile(path.join(root, "value.txt"), "hello\nworld\n"),
      fs.promises.writeFile(
        path.join(root, "src", "value.ts"),
        "export const value = 'hello';\n",
      ),
    ]);
    const signal = new AbortController().signal;
    await expect(executeWorkspaceReadTool({
      name: "read",
      path: path.join(root, "value.txt"),
      payload: {},
      signal,
    })).resolves.toEqual({
      content: [{ type: "text", text: "hello\nworld\n" }],
    });
    await expect(executeWorkspaceReadTool({
      name: "grep",
      path: root,
      payload: { pattern: "hello", limit: 10 },
      signal,
    })).resolves.toMatchObject({
      content: [expect.objectContaining({
        type: "text",
        text: expect.stringContaining("value.ts:1:"),
      })],
    });
    await expect(executeWorkspaceReadTool({
      name: "find",
      path: root,
      payload: { pattern: "*.ts" },
      signal,
    })).resolves.toEqual({
      content: [{ type: "text", text: "src/value.ts" }],
    });
    await expect(executeWorkspaceReadTool({
      name: "ls",
      path: root,
      payload: {},
      signal,
    })).resolves.toEqual({
      content: [{ type: "text", text: "src/\nvalue.txt" }],
    });
  });
});
