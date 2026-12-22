import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerProfiler from "./profiler.ts";

export default function helpersExtension(pi: ExtensionAPI): void {
	registerProfiler(pi);
}
