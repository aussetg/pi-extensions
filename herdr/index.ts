/**
 * herdr-core and herdr-app in pi.
 *
 * hc types messages between agents into pi as `<hc …>…</hc>` text. Input made
 * only of such envelopes becomes an `hc` custom message instead of a user
 * message: the model sees the same text, the transcript shows who sent it.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseHc } from "./envelope.ts";
import { renderHc } from "./render.ts";

export default function (pi: ExtensionAPI): void {
	pi.registerMessageRenderer("hc", renderHc);

	pi.on("input", (event) => {
		if (event.source === "extension" || event.images?.length || !parseHc(event.text)) return;
		pi.sendMessage(
			{ customType: "hc", content: event.text, display: true },
			{ triggerTurn: true, deliverAs: event.streamingBehavior === "followUp" ? "followUp" : "steer" },
		);
		return { action: "handled" };
	});
}
