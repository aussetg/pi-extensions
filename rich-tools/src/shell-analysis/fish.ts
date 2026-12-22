// fish: simple commands, pipelines, `&&` `||` `and` `or` `not`, redirections and
// single-valued `set`. Blocks, functions and command substitutions are refused.
import type { ShellAssignmentSyntax, ShellRedirectionSyntax, ShellStatementSyntax, ShellWordSyntax } from "./analyze.ts";
import {
  command,
  decodedWord,
  type FrontendScript,
  literalText,
  SourceReader,
  WordPieces,
} from "./frontend.ts";
import type { DecodedWord, RedirectionKind, ShellAnalysisLimits } from "./types.ts";

type Word = ShellWordSyntax & {
  /** The text of a word without quotes, escapes or expansions: only those can be keywords. */
  bare?: string;
};
type Token =
  | { type: "word"; word: Word; start: number; end: number }
  | { type: "redirection"; kind: RedirectionKind; operator: string; fd?: number; start: number; end: number }
  | { type: ";" | "\n" | "|" | "&|" | "&&" | "||"; start: number; end: number };

const REDIRECTIONS: Record<string, [RedirectionKind, string]> = {
  "<": ["input", "<"], ">": ["output", ">"], ">?": ["output", ">"], ">>": ["append", ">>"],
  "&>": ["output", "&>"], "&>>": ["append", "&>>"], ">&": ["file_descriptor", ">&"], "<&": ["file_descriptor", "<&"],
};
const ESCAPES: Record<string, string> = {
  n: "\n", t: "\t", r: "\r", e: "\x1b", a: "\x07", b: "\b", f: "\f", v: "\v",
};
/** Commands that run code, or that fish reads as syntax. */
const KEYWORDS = new Set([
  "if", "else", "while", "for", "in", "switch", "case", "function", "begin", "end", "time", "builtin", "command",
  "exec", "return", "break", "continue", "and", "or", "not", "!", "[",
]);
/** Set by fish itself, whatever the environment says. */
const FISH_VARIABLES = new Set([
  "argv", "status", "pipestatus", "version", "FISH_VERSION", "history", "hostname", "umask", "fish_pid", "last_pid",
  "COLUMNS", "LINES", "_",
]);

export function parseFish(source: string, limits: ShellAnalysisLimits): FrontendScript {
  const reader = new SourceReader(source, limits);
  const tokens = [...tokenize(reader)];
  return { body: new FishParser(reader, tokens).script(), tokens: reader.tokens };
}

function* tokenize(reader: SourceReader): Generator<Token> {
  while (true) {
    reader.take(/(?:[ \t\r]|\\\n)+/y);
    if (reader.done) return;
    if (reader.char === "#") {
      reader.take(/[^\n]*/y);
      continue;
    }
    reader.countToken();
    const start = reader.offset;
    const separator = reader.take(/[;\n]/y) as ";" | "\n" | undefined;
    if (separator) {
      yield { type: separator, start, end: reader.offset };
      continue;
    }
    const redirection = reader.take(/&>>?(?!\?)|\d*(?:>>|>\?|>&|<&|>|<)(?![?|])/y);
    if (redirection) {
      const fd = /^\d+/.exec(redirection)?.[0];
      const [kind, operator] = REDIRECTIONS[redirection.slice(fd?.length ?? 0)]!;
      yield { type: "redirection", kind, operator, ...(fd ? { fd: Number(fd) } : {}), start, end: reader.offset };
      continue;
    }
    const operator = reader.take(/&&|\|\||&\||\|/y) as "&&" | "||" | "&|" | "|" | undefined;
    if (operator) {
      yield { type: operator, start, end: reader.offset };
      continue;
    }
    yield { type: "word", word: readWord(reader), start, end: reader.offset };
  }
}

function readWord(reader: SourceReader): Word {
  const start = reader.offset;
  const word = new WordPieces();
  let dynamic: DecodedWord | undefined;
  let bare = true;

  if (reader.take(/~(?=[\s/;|<>]|$)/y)) {
    word.variable("HOME");
    bare = false;
  } else if (reader.char === "~" || reader.startsWith("%self")) {
    dynamic = { dynamic: "unsupported_expansion" };
  }

  while (!reader.done && !/[\s;|<>]/.test(reader.char)) {
    const plain = reader.take(/[^\s;|<>&()'"\\$*{}]+/y);
    if (plain) {
      word.text(plain);
      continue;
    }
    bare = false;
    switch (reader.char) {
      case "'":
        word.text(readSingleQuoted(reader));
        break;
      case '"':
        readDoubleQuoted(reader, word);
        break;
      case "$":
        readVariable(reader, word);
        break;
      case "\\": {
        const escaped = reader.source[reader.offset + 1];
        if (escaped === undefined || /[\nxXuUcM0-7]/.test(escaped)) reader.unsupported("escape");
        word.text(ESCAPES[escaped] ?? escaped);
        reader.offset += 2;
        break;
      }
      case "*":
        dynamic ??= { dynamic: "glob" };
        reader.offset += 1;
        break;
      case "{":
      case "}":
        dynamic = { dynamic: "unsupported_expansion" };
        reader.offset += 1;
        break;
      case "(":
        reader.unsupported("command substitution");
      default:
        reader.unsupported(JSON.stringify(reader.char));
    }
  }

  if (reader.offset === start) reader.unsupported("redirection");
  const at = reader.slice(start, reader.offset);
  return { ...decodedWord(at, dynamic ?? word.decoded()), ...(bare ? { bare: at.source } : {}) };
}

function readSingleQuoted(reader: SourceReader): string {
  const quoted = reader.take(/'(?:[^'\\]|\\[^])*'/y);
  if (!quoted) reader.invalid("unterminated string");
  return quoted.slice(1, -1).replace(/\\(['\\])/g, "$1");
}

function readDoubleQuoted(reader: SourceReader, word: WordPieces): void {
  const start = reader.offset++;
  word.text("");
  while (reader.char !== '"') {
    if (reader.done) reader.invalid("unterminated string", start);
    const plain = reader.take(/[^"\\$]+/y);
    if (plain) word.text(plain);
    else if (reader.char === "$") readVariable(reader, word);
    else {
      const escaped = reader.source.slice(reader.offset, reader.offset + 2);
      word.text(escaped === "\\\n" ? "" : /^\\["$\\]$/.test(escaped) ? escaped[1]! : escaped);
      reader.offset += 2;
    }
  }
  reader.offset += 1;
}

function readVariable(reader: SourceReader, word: WordPieces): void {
  const name = reader.take(/\$[A-Za-z0-9_]+(?!\[)(?![A-Za-z0-9_])/y)?.slice(1);
  // Lists: `$x[1]`, and the `*PATH` variables, which fish splits at colons.
  if (!name || name.endsWith("PATH") || FISH_VARIABLES.has(name)) reader.unsupported("variable expansion");
  word.variable(name);
}

class FishParser {
  private readonly reader: SourceReader;
  private readonly tokens: Token[];
  private index = 0;

  constructor(reader: SourceReader, tokens: Token[]) {
    this.reader = reader;
    this.tokens = tokens;
  }

  script(): ShellStatementSyntax[] {
    const body: ShellStatementSyntax[] = [];
    while (true) {
      this.skip(";", "\n");
      if (!this.peek()) return body;
      const conjunction = this.keyword("and") ? "&&" : this.keyword("or") ? "||" : undefined;
      // `a; and b` is `a && b`: it tests the status of the statement before it.
      let left = conjunction && body.pop();
      if (conjunction && !left) this.reader.unsupported("leading conjunction");
      let operator: "&&" | "||" | undefined = conjunction;
      while (true) {
        const right = this.pipeline();
        left = left && operator ? this.join(operator, left, right) : right;
        const next = this.peek();
        if (next?.type !== "&&" && next?.type !== "||") break;
        operator = next.type;
        this.index += 1;
        this.skip("\n");
      }
      body.push(left);
      const next = this.peek();
      if (next && next.type !== ";" && next.type !== "\n") this.reader.unsupported(next.type, next.start);
    }
  }

  private pipeline(): ShellStatementSyntax {
    const stages = [this.stage()];
    const operators: Array<"|" | "|&"> = [];
    for (let next = this.peek(); next?.type === "|" || next?.type === "&|"; next = this.peek()) {
      operators.push(next.type === "|" ? "|" : "|&");
      this.index += 1;
      this.skip("\n");
      stages.push(this.stage());
    }
    this.reader.checkStages(stages.length);
    if (stages.length === 1) return stages[0]!;
    return { kind: "pipeline", ...this.between(stages[0]!, stages.at(-1)!), stages, operators };
  }

  private stage(): ShellStatementSyntax {
    const start = this.peek()?.start ?? this.reader.source.length;
    if (this.keyword("not") || this.keyword("!")) {
      const body = this.stage();
      return { kind: "negated", ...this.reader.slice(start, body.span.end), body };
    }

    const words: Word[] = [];
    const redirections: ShellRedirectionSyntax[] = [];
    let end = start;
    for (let token = this.peek(); token?.type === "word" || token?.type === "redirection"; token = this.peek()) {
      this.index += 1;
      if (token.type === "word") {
        words.push(token.word);
        end = token.end;
        continue;
      }
      const target = this.peek();
      if (target?.type !== "word") this.reader.invalid("redirection has no target", token.start);
      this.index += 1;
      end = target.end;
      redirections.push({
        kind: "redirection", ...this.reader.slice(token.start, end),
        redirectionKind: token.kind, operator: token.operator, target: target.word,
        ...(token.fd === undefined ? {} : { fileDescriptor: token.fd }),
      });
    }

    const assignments = this.takeAssignments(words);
    const name = words[0]?.bare;
    if (words.length === 0) this.reader.invalid("expected a command", start);
    if (name && KEYWORDS.has(name)) this.reader.unsupported(name, start);
    const at = this.reader.slice(start, end);
    if (name === "set") {
      if (assignments.length > 0 || redirections.length > 0) this.reader.unsupported("set", start);
      return this.setVariable(words.slice(1), at);
    }
    const first = literalText(words[1]);
    // fish keeps a directory history for `cd -`, and has its own echo options.
    if ((name === "cd" && first === "-") || (name === "echo" && /^-[nsEe]+$/.test(first ?? ""))) {
      this.reader.unsupported(`${name} option`, start);
    }
    return command(at, words, { assignments, redirections });
  }

  /** `NAME=value command`. Unlike Bash, the command's own words already see the value. */
  private takeAssignments(words: Word[]): ShellAssignmentSyntax[] {
    const assignments: ShellAssignmentSyntax[] = [];
    while (words.length > 0) {
      const word = words[0]!;
      const name = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(word.source)?.[1];
      if (!name) break;
      if (!word.decoded || !("pieces" in word.decoded)) this.reader.unsupported("assignment", word.span.start);
      const [first, ...rest] = word.decoded.pieces;
      const value = decodedWord(
        this.reader.slice(word.span.start + name.length + 1, word.span.end),
        { pieces: [(first as string).slice(name.length + 1), ...rest] },
      );
      assignments.push({ kind: "assignment", source: word.source, span: word.span, name, append: false, value });
      words.shift();
    }
    const names = new Set(assignments.map(({ name }) => name));
    const usesOne = words.some(({ decoded }) => decoded && "pieces" in decoded &&
      decoded.pieces.some((piece) => typeof piece !== "string" && names.has(piece.variable)));
    if (usesOne) this.reader.unsupported("assignment used by its own command", words[0]!.span.start);
    return assignments;
  }

  /** `set [-lgxf] NAME VALUE`; lists, tests and erasures are refused. */
  private setVariable(
    args: Word[],
    at: ReturnType<SourceReader["slice"]>,
  ): ShellAssignmentSyntax {
    const words = [...args];
    while (/^-[lgxf]+$/.test(words[0]?.bare ?? "")) words.shift();
    const [target, value] = words;
    if (words.length !== 2 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(target?.bare ?? "") || value?.source.startsWith("-")) {
      this.reader.unsupported("set", at.span.start);
    }
    return { kind: "assignment", ...at, name: target!.bare!, append: false, value };
  }

  private join(operator: "&&" | "||", left: ShellStatementSyntax, right: ShellStatementSyntax): ShellStatementSyntax {
    return { kind: "and_or", ...this.between(left, right), operator, left, right };
  }

  private between(left: ShellStatementSyntax, right: ShellStatementSyntax) {
    return this.reader.slice(left.span.start, right.span.end);
  }

  private keyword(text: string): boolean {
    const token = this.peek();
    if (token?.type !== "word" || token.word.bare !== text) return false;
    this.index += 1;
    return true;
  }

  private skip(...types: Array<Token["type"]>): void {
    for (let token = this.peek(); token && types.includes(token.type); token = this.peek()) this.index += 1;
  }

  private peek(): Token | undefined { return this.tokens[this.index]; }
}
