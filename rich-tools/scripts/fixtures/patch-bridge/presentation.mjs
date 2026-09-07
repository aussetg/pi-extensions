// Render saved acceptance evidence with the installed Pi runtime, without edits.
import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import registerFixture from "./extension.mjs";
import { renderPatchChildren } from "../../../src/patch-bridge/render.ts";
import { renderApplyPatchCall, renderApplyPatchResult } from "../../../src/render.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { initTheme } from "@earendil-works/pi-coding-agent";

export default function (pi) {
  assert.equal(process.env.PATCH_BRIDGE_TEST_SCENARIO, "restore");
  registerFixture(pi);
  pi.on("agent_end", async (_event, ctx) => {
    if (process.env.PATCH_BRIDGE_PRESENTATION_THEME) {
      // Print mode does not select the interactive theme itself.
      initTheme(process.env.PATCH_BRIDGE_PRESENTATION_THEME);
      assert.equal(ctx.ui.theme.name, process.env.PATCH_BRIDGE_PRESENTATION_THEME);
      assert.match(ctx.ui.theme.bg("toolSuccessBg", "probe"), /\x1b\[48;2;/,
        "Presentation previews must use true colour, not a quantized terminal fallback");
    }
    const evidence = JSON.parse(await fs.readFile(process.env.PATCH_BRIDGE_PRESENTATION_DATA, "utf8"));
    const receipts = evidence.records.filter((entry) => entry.data.phase === "settled").map((entry) => entry.data.receipt);
    const examples = [
      ["batch", receipts.filter((receipt) => receipt.mutation.results.some((entry) => entry.path.endsWith("after_reload.py")))],
      ["failures", receipts.filter((receipt) => ["partial", "rejected"].includes(receipt.mutation.outcome))],
    ];
    const rendered = [];
    for (const [name, receipts] of examples) {
      for (const expanded of [false, true]) {
        const details = { piPatchBridge: { version: 1, receipts } };
        for (const width of [30, 100, 140]) {
          const lines = renderPatchChildren(details, expanded, ctx.ui.theme, {
            cwd: "/home/aussetg/.pi/agent/extensions", isPartial: false,
          }).render(width);
          assert(lines.every((line) => visibleWidth(line) <= width));
          rendered.push({ name, expanded, width, lines });
        }
      }
    }
    // Side-by-side reference: the bridge must use the native tool's colours.
    const sample = receipts.find((receipt) => receipt.formatting.status === "completed" && receipt.preview?.results.length === 1);
    assert(sample);
    const nativeContext = { isPartial: false, isError: false, cwd: sample.cwd };
    const native = [
      ...renderApplyPatchCall({ operations: sample.preview.results.map(({ type, path }) => ({ type, path })) },
        ctx.ui.theme, nativeContext).render(100),
      ...renderApplyPatchResult({ content: [], details: {
        stage: "done", fuzz: 0, results: sample.preview.results, warnings: [], piCodeFeedback: sample.codeFeedback,
      } }, { expanded: false, isPartial: false }, ctx.ui.theme, nativeContext).render(100),
    ];
    rendered.push({ name: "native-reference", expanded: false, width: 100, lines: native });
    await fs.writeFile(path.join(ctx.cwd, "presentation.json"), JSON.stringify(rendered));
  });
}
