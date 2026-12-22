import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerAutoswitch from "./autoswitch.ts";
import registerQuota from "./quota.ts";

export default function codexExtension(pi: ExtensionAPI): void {
	registerAutoswitch(pi);
	registerQuota(pi);
}
