/**
 * Cooperate with pi's built-in LaTeX renderer.
 *
 * Pi's TUI Markdown renderer already converts LaTeX math to Unicode — including
 * stacked fractions, operator limits, matrices, accents, and graceful fallback
 * — but styles only `\mathbb` and treats every other font command as plain.
 * This extension layers font styling (`\mathbf`, `\mathcal`, `\mathfrak`,
 * `\mathscr`, `\mathit`, `\mathsf`, `\mathtt`, `\boldsymbol`, …) on top, tuned
 * for PragmataPro's mathematical-alphanumeric glyphs.
 *
 * Registered as a display-only markdown transformer, it runs before the
 * built-in renderer and rewrites font commands inside closed math spans only.
 * The original message, session, and model context are never touched.
 */

// @ts-ignore Pi provides this package to extensions at runtime.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { convertFonts } from "./fonts.ts";
import { mapMath } from "./scanner.ts";

export default function (pi: ExtensionAPI): void {
	pi.registerMarkdownTransformer((markdown: string) => mapMath(markdown, convertFonts));
}
