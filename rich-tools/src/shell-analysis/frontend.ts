// What the fish and nu frontends share. Both turn a command into the syntax
// tree of analyze.ts, and throw on anything they do not fully understand.
import type {
  ShellCommandSyntax,
  ShellSourceSpan,
  ShellStatementSyntax,
  ShellWordSyntax,
} from "./analyze.ts";
import type { DecodedWord, ShellAnalysisLimits, UnknownReason } from "./types.ts";

export type FrontendFailureReason = Extract<UnknownReason, "parse_error" | "analysis_limit" | "unsupported_syntax">;

export class ShellFrontendError extends Error {
  readonly reason: FrontendFailureReason;
  readonly node?: { type: string; startIndex: number; endIndex: number };

  constructor(reason: FrontendFailureReason, message: string, node?: ShellFrontendError["node"]) {
    super(message);
    this.reason = reason;
    this.node = node;
  }
}

export interface FrontendScript {
  body: ShellStatementSyntax[];
  tokens: number;
}

/** A cursor over the command, with the errors and limits of a frontend. */
export class SourceReader {
  readonly source: string;
  readonly limits: ShellAnalysisLimits;
  offset = 0;
  tokens = 0;

  constructor(source: string, limits: ShellAnalysisLimits) {
    this.source = source;
    this.limits = limits;
  }

  get char(): string { return this.source[this.offset] ?? ""; }
  get done(): boolean { return this.offset >= this.source.length; }

  startsWith(text: string): boolean { return this.source.startsWith(text, this.offset); }

  /** Consumes and returns what a sticky expression matches here. */
  take(pattern: RegExp): string | undefined {
    pattern.lastIndex = this.offset;
    const match = pattern.exec(this.source)?.[0];
    if (match) this.offset += match.length;
    return match || undefined;
  }

  countToken(): void {
    this.tokens += 1;
    if (this.tokens > this.limits.maxAstNodes) {
      throw new ShellFrontendError("analysis_limit", `command exceeds ${this.limits.maxAstNodes} tokens`);
    }
  }

  checkStages(count: number): void {
    if (count > this.limits.maxPipelineStages) {
      throw new ShellFrontendError(
        "analysis_limit",
        `pipeline has ${count} stages; limit is ${this.limits.maxPipelineStages}`,
      );
    }
  }

  unsupported(what: string, start = this.offset): never {
    throw new ShellFrontendError("unsupported_syntax", `unsupported ${what}`, this.node(what, start));
  }

  invalid(what: string, start = this.offset): never {
    throw new ShellFrontendError("parse_error", what, this.node(what, start));
  }

  slice(start: number, end: number): { source: string; span: ShellSourceSpan } {
    return { source: this.source.slice(start, end), span: { start, end } };
  }

  private node(type: string, start: number) {
    return { type, startIndex: start, endIndex: Math.max(start, this.offset) };
  }
}

/** Collects the parts of one word; adjacent text is joined. */
export class WordPieces {
  readonly pieces: Array<string | { variable: string }> = [];

  text(value: string): void {
    const last = this.pieces.length - 1;
    if (typeof this.pieces[last] === "string") this.pieces[last] += value;
    else this.pieces.push(value);
  }

  variable(name: string): void { this.pieces.push({ variable: name }); }

  decoded(): DecodedWord { return { pieces: this.pieces.length > 0 ? this.pieces : [""] }; }
}

export function decodedWord(at: { source: string; span: ShellSourceSpan }, decoded: DecodedWord): ShellWordSyntax {
  return { kind: "word", ...at, form: "decoded", parts: [], decoded };
}

export function literalWord(at: { source: string; span: ShellSourceSpan }, text: string): ShellWordSyntax {
  return decodedWord(at, { pieces: [text] });
}

/** The literal value of a word without variables or globs. */
export function literalText(word: ShellWordSyntax | undefined): string | undefined {
  const decoded = word?.decoded;
  return decoded && "pieces" in decoded && decoded.pieces.length === 1 && typeof decoded.pieces[0] === "string"
    ? decoded.pieces[0]
    : undefined;
}

export function command(
  at: { source: string; span: ShellSourceSpan },
  words: ShellWordSyntax[],
  rest: Partial<Pick<ShellCommandSyntax, "assignments" | "redirections">> = {},
): ShellCommandSyntax {
  return {
    kind: "command", ...at, assignments: [], redirections: [], ...rest,
    name: words[0], arguments: words.slice(1),
  };
}
