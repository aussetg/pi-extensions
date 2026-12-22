import { resetPierreHighlightCache } from "./highlight-cache.ts";
import { resetPierreRowCache } from "./rows.ts";

export function resetPierreRendererState(): void {
  resetPierreHighlightCache();
  resetPierreRowCache();
}
