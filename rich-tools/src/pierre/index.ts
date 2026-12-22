export {
  PierreInlineDiffComponent,
  PierreStatusComponent,
  type PierreInlineDiffOptions,
  type PierreLimitedRenderResult,
} from "./component.ts";
export { resetPierreHighlightCache } from "./highlight-cache.ts";
export {
  buildPiHighlightedDiff,
  hasHighlightedLines,
  normalizeHighlightedDiffSet,
} from "./highlight.ts";
export { resetPierreRendererState } from "./reset.ts";
export {
  MAX_DIFF_INPUT_BYTES,
  buildPierreCreatePayload,
  buildPierreDeletePayload,
  buildPierreNumberedDiffPayload,
  buildPierreUnifiedPatchPayload,
  buildPierreUpdatePayload,
  normalizeDiffMetadataLanguage,
  type BuildPierreCreatePayloadOptions,
  type BuildPierreDeletePayloadOptions,
  type BuildPierreNumberedDiffPayloadOptions,
  type BuildPierreUnifiedPatchPayloadOptions,
  type BuildPierreUpdatePayloadOptions,
} from "./metadata.ts";
export { getPierreAppearance, getPierrePalette } from "./theme.ts";
export type {
  HighlightedDiffCode,
  HighlightedDiffSet,
  PierreAppearance,
  PierreDiffPayload,
} from "./types.ts";
