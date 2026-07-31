import { padToWidth, sanitizeRenderedLine } from "../utils/truncate.js";

const MAX_RENDERED_LINES = 2_000;

export interface ComponentLike {
  render(width: number): string[];
  invalidate(): void;
}

export interface CompiledLineBackground {
  apply(line: string): string;
}

export interface StaticTextOptions {
  preserveAnsi?: boolean;
  background?: CompiledLineBackground;
}

export class StaticTextComponent implements ComponentLike {
  private cachedWidth?: number;
  private cachedLines?: string[];

  constructor(
    private text: string | string[],
    private options: StaticTextOptions = {},
  ) {}

  setText(text: string | string[]): void {
    this.text = text;
    this.invalidate();
  }

  setOptions(options: StaticTextOptions): void {
    this.options = options;
    this.invalidate();
  }

  update(text: string | string[], options: StaticTextOptions = this.options): void {
    this.text = text;
    this.options = options;
    this.invalidate();
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
    const raw = Array.isArray(this.text) ? this.text : this.text.split("\n");
    this.cachedLines = raw.slice(0, MAX_RENDERED_LINES).map((line) => {
      const padded = padToWidth(
        sanitizeRenderedLine(line, 16_384, {
          preserveAnsi: this.options.preserveAnsi,
        }),
        width,
      );
      return this.options.background
        ? this.options.background.apply(padded)
        : padded;
    });
    this.cachedWidth = width;
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }
}

/** Compile a background once, then cheaply restore it across nested SGR resets. */
export function compileLineBackground(
  background: (text: string) => string,
): CompiledLineBackground {
  const marker = "__pi_workflow_background__";
  const sample = background(marker);
  const markerAt = sample.indexOf(marker);
  if (markerAt < 0) return { apply: background };
  const prefix = sample.slice(0, markerAt);
  const suffix = sample.slice(markerAt + marker.length);
  return {
    apply(line: string): string {
      if (!line.includes("\u001b[")) return `${prefix}${line}${suffix}`;
      const restored = line.replace(
        /\u001b\[[0-9;:]*m/gu,
        sequence => `${sequence}${prefix}`,
      );
      return `${prefix}${restored}${suffix}`;
    },
  };
}
