// nu: pipelines of external commands and of the read-only builtins below.
//
// Where a builtin does exactly what a POSIX command does, the tree holds that
// command (`lines | skip 2 | first 5` is `tail -n +3 | head -n 5`), so the
// adapters need no nu knowledge. Other pure operations on the data become one
// "query" stage that keeps nu's own text. Closures, subexpressions, control flow
// and writes are refused.
import type { ShellPipelineSyntax, ShellRedirectionSyntax, ShellStatementSyntax, ShellWordSyntax } from "./analyze.ts";
import {
  command,
  decodedWord,
  type FrontendScript,
  literalText,
  literalWord,
  SourceReader,
  WordPieces,
} from "./frontend.ts";
import type { DynamicValueReason, ShellAnalysisLimits } from "./types.ts";

type Word = ShellWordSyntax & {
  /** Text written without quotes. */
  bare?: string;
};
type Token = { type: "word"; word: Word; start: number; end: number } | { type: ";" | "\n" | "|"; start: number; end: number };
type Stage = { words: Word[]; start: number; end: number };

/** What flows between two stages. */
type Flow =
  /** Raw text: an external command's output, or a file that nu does not parse. */
  | "bytes"
  | "lines"
  /** Records: parsed files and `ls`. */
  | "table"
  /** Something a query stage made. */
  | "queried";

/** Extensions that `open` parses: `help commands | where name starts-with "from "`, and SQLite. */
export const PARSED_EXTENSIONS: ReadonlySet<string> = new Set([
  "csv", "json", "kdl", "md", "msgpack", "msgpackz", "nuon", "ods", "ssv", "toml", "tsv", "url", "xlsx", "xml",
  "yaml", "yml", "dotenv", "db", "db3", "sqlite", "sqlite3",
]);

/** Builtins with the name of a command that the adapters know: only `^name` is that command. */
export const SHADOWED_COMMANDS: ReadonlySet<string> = new Set(["du", "echo", "find", "sort", "tee", "uniq"]);

/** Builtins that only reshape or select what they are given. */
const QUERIES = new Set([
  "columns", "compact", "describe", "drop", "enumerate", "find", "first", "flatten", "get", "group-by", "histogram",
  "is-empty", "is-not-empty", "last", "length", "lines", "math", "parse", "reject", "rename", "reverse", "select", "skip",
  "sort", "sort-by", "split", "str", "table", "take", "to", "transpose", "uniq", "uniq-by", "values", "where", "wrap",
]);
/** The queries that also take raw text. */
const TEXT_QUERIES = new Set(["describe", "detect", "find", "from", "is-empty", "is-not-empty", "parse", "split", "str"]);

const REDIRECTIONS: Record<string, { operator: string; fd?: number }> = {
  "o>": { operator: ">" }, "out>": { operator: ">" }, "o>>": { operator: ">>" }, "out>>": { operator: ">>" },
  "e>": { operator: ">", fd: 2 }, "err>": { operator: ">", fd: 2 },
  "e>>": { operator: ">>", fd: 2 }, "err>>": { operator: ">>", fd: 2 },
  "o+e>": { operator: "&>" }, "out+err>": { operator: "&>" }, "e+o>": { operator: "&>" }, "err+out>": { operator: "&>" },
  "o+e>>": { operator: "&>>" }, "out+err>>": { operator: "&>>" },
};

export function parseNu(source: string, limits: ShellAnalysisLimits): FrontendScript {
  const reader = new SourceReader(source, limits);
  const statements = splitStatements(reader, [...tokenize(reader)]);
  const body = statements.map((stages, index) => {
    const { statement, value } = parseStatement(reader, stages);
    // nu shows only the value of the last pipeline: a read before it is lost.
    if (value && index < statements.length - 1) reader.unsupported("discarded value", stages[0]!.start);
    return statement;
  });
  return { body, tokens: reader.tokens };
}

function* tokenize(reader: SourceReader): Generator<Token> {
  while (true) {
    reader.take(/[ \t\r]+/y);
    if (reader.done) return;
    if (reader.char === "#") {
      reader.take(/[^\n]*/y);
      continue;
    }
    reader.countToken();
    const start = reader.offset;
    const separator = reader.take(/[;\n|]/y) as ";" | "\n" | "|" | undefined;
    if (separator) yield { type: separator, start, end: reader.offset };
    else yield { type: "word", word: readWord(reader), start, end: reader.offset };
  }
}

function splitStatements(reader: SourceReader, tokens: Token[]): Stage[][] {
  const statements: Stage[][] = [];
  let stages: Stage[] = [];
  let stage: Stage | undefined;
  let piped = false;

  const endStage = () => {
    if (stage) stages.push(stage);
    stage = undefined;
  };
  const endStatement = () => {
    endStage();
    if (stages.length > 0) statements.push(stages);
    reader.checkStages(stages.length);
    stages = [];
  };

  tokens.forEach((token, index) => {
    if (token.type === "word") {
      stage ??= { words: [], start: token.start, end: token.end };
      stage.words.push(token.word);
      stage.end = token.end;
      piped = false;
      return;
    }
    if (token.type === "|") {
      if (!stage && (piped || stages.length === 0)) reader.invalid("empty pipeline stage", token.start);
      endStage();
      piped = true;
      return;
    }
    // A pipeline goes on after a line that ends, or before one that starts, with `|`.
    const next = tokens.slice(index + 1).find(({ type }) => type !== "\n");
    if (token.type === "\n" && (piped || next?.type === "|")) {
      endStage();
      return;
    }
    if (piped) reader.invalid("empty pipeline stage", token.start);
    endStatement();
  });
  if (piped) reader.invalid("empty pipeline stage");
  endStatement();
  return statements;
}

function readWord(reader: SourceReader): Word {
  const start = reader.offset;
  const word = new WordPieces();
  let bare = true;
  let dynamic: DynamicValueReason | undefined;

  const raw = /r(#+)'/y;
  raw.lastIndex = start;
  const fence = raw.exec(reader.source)?.[1];
  if (fence) {
    const end = reader.source.indexOf(`'${fence}`, start + fence.length + 2);
    if (end < 0) reader.invalid("unterminated string", start);
    word.text(reader.source.slice(start + fence.length + 2, end));
    reader.offset = end + 1 + fence.length;
    bare = false;
  } else if (reader.char === "$") {
    bare = false;
    if (/\$["']/y.test(reader.source.slice(start, start + 2))) readInterpolation(reader, word);
    else {
      const name = reader.take(/\$(?:env\.)?[A-Za-z_][A-Za-z0-9_-]*(?![\w.?-])/y);
      if (name) word.variable(variableName(name));
      // `$it.size` in a condition. Elsewhere the value stays unknown.
      else if (reader.take(/\$[A-Za-z_][\w.?-]*/y)) dynamic = "unsupported_expansion";
      else reader.unsupported("variable access");
    }
  } else if (reader.take(/~(?=[\s/;|]|$)/y)) {
    word.variable("HOME");
    bare = false;
  } else if (/[~([{]/.test(reader.char)) {
    reader.unsupported(JSON.stringify(reader.char));
  }

  while (!reader.done && !/[\s;|]/.test(reader.char)) {
    // After an opening quote, a variable or a raw string, nu ends the word.
    if (fence || reader.source[start] === "$") reader.unsupported("joined expression");
    const plain = reader.take(/[^\s;|"'`$()\[\]{}*?]+/y);
    if (plain) word.text(plain);
    else if (/["']/.test(reader.char)) {
      word.text(readString(reader));
      bare = false;
    } else if (/[*?]/.test(reader.char)) {
      dynamic = "glob";
      word.text(reader.char);
      reader.offset += 1;
    } else {
      reader.unsupported(JSON.stringify(reader.char));
    }
  }

  const at = reader.slice(start, reader.offset);
  // `...` climbs directories.
  if (bare && /(?:^|\/)\.{3,}(?:\/|$)/.test(at.source)) reader.unsupported("directory shorthand", start);
  return {
    ...decodedWord(at, dynamic ? { dynamic } : word.decoded()),
    ...(bare ? { bare: at.source } : {}),
  };
}

function readString(reader: SourceReader): string {
  const quoted = reader.take(/'[^']*'|"(?:[^"\\]|\\[^])*"/y);
  if (!quoted) reader.invalid("unterminated string");
  return quoted[0] === "'" ? quoted.slice(1, -1) : unescape(reader, quoted.slice(1, -1));
}

function unescape(reader: SourceReader, text: string): string {
  return text.replace(/\\([^])/g, (_, char: string) => {
    const value = ({ n: "\n", t: "\t", r: "\r", '"': '"', "'": "'", "\\": "\\", "/": "/", "(": "(", ")": ")", $: "$" } as
      Record<string, string>)[char];
    return value ?? reader.unsupported("escape");
  });
}

/** `$"($dir)/file"`: only plain variables may be interpolated. */
function readInterpolation(reader: SourceReader, word: WordPieces): void {
  const quote = reader.source[reader.offset + 1]!;
  const text = reader.take(quote === "'" ? /\$'[^']*'/y : /\$"(?:[^"\\]|\\[^])*"/y);
  if (!text) reader.invalid("unterminated string");
  word.text("");
  for (const part of text.slice(2, -1).split(/((?<!\\)\([^()]*\))/)) {
    const name = /^\((\$(?:env\.)?[A-Za-z_][A-Za-z0-9_-]*)\)$/.exec(part)?.[1];
    if (name) word.variable(variableName(name));
    else if (/(?<!\\)[()]/.test(part)) reader.unsupported("interpolation");
    else word.text(quote === '"' ? unescape(reader, part) : part);
  }
}

/** `$env.X` is the environment's X; `$x` keeps its `$`, so that the two never mix. */
function variableName(source: string): string {
  return source.startsWith("$env.") ? source.slice("$env.".length) : source;
}

function parseStatement(reader: SourceReader, stages: Stage[]): { statement: ShellStatementSyntax; value: boolean } {
  const first = stages[0]!;
  const at = reader.slice(first.start, stages.at(-1)!.end);
  const assignment = stages.length === 1 ? parseAssignment(reader, first) : undefined;
  if (assignment) return { statement: assignment, value: false };

  const lowered: ShellStatementSyntax[] = [];
  let flow: Flow | undefined;
  let source: "file" | "listing" | "external" = "external";
  let value = false;
  let query: { start: number; end: number } | undefined;

  for (const stage of stages) {
    const name = stage.words[0]!.bare;
    if (!name) reader.unsupported("expression", stage.start);
    const stageAt = reader.slice(stage.start, stage.end);
    const posix = (...argv: string[]) =>
      lowered.push(command(stageAt, argv.map((text) => literalWord(stageAt, text))));

    if (flow === undefined) {
      const opened = lowerSource(reader, stage, name);
      if (opened) {
        lowered.push(opened.statement);
        ({ flow, source } = opened);
        value = true;
        continue;
      }
      if (["cd", "print", "pwd", "echo"].includes(name)) {
        if (stages.length > 1) reader.unsupported(`piped ${name}`, stage.start);
        return { statement: lowerSimple(reader, stage, name), value: name === "echo" };
      }
    }

    const external = name.startsWith("^") || !(flow === undefined ? SHADOWED_COMMANDS : QUERIES_AND_TEXT).has(name);
    if (external) {
      if (flow !== undefined && flow !== "bytes") reader.unsupported("value piped to an external command", stage.start);
      lowered.push(lowerExternal(reader, stage));
      flow = "bytes";
      value = false;
      continue;
    }
    if (flow === undefined) reader.unsupported(name, stage.start);
    value = true;

    if (flow === "bytes" && name === "lines" && stage.words.length === 1) {
      flow = "lines";
      continue;
    }
    if (flow === "lines") {
      const selected = lineCommand(stage, source === "file" && lowered.length === 1);
      if (selected) {
        posix(...selected);
        // A single line, or found lines, can only be queried further.
        if (selected[0] === "rg" || name === "get") source = "external";
        continue;
      }
    }
    if (flow === "bytes" && !TEXT_QUERIES.has(name)) reader.unsupported(`${name} on raw text`, stage.start);
    for (const word of stage.words) {
      if (word.bare && word.bare in REDIRECTIONS) reader.unsupported("redirection", stage.start);
    }
    query = { start: query?.start ?? stage.start, end: stage.end };
    flow = "queried";
  }

  if (query) {
    // Whatever follows the first query is part of it, so there is one, at the end.
    const text = reader.slice(query.start, query.end);
    lowered.push({ kind: "query", ...text });
  }
  const statement: ShellStatementSyntax = lowered.length === 1 ? lowered[0]! : {
    kind: "pipeline", ...at, stages: lowered, operators: lowered.slice(1).map(() => "|"),
  } satisfies ShellPipelineSyntax;
  return { statement, value };
}

const QUERIES_AND_TEXT: ReadonlySet<string> = new Set([...QUERIES, ...TEXT_QUERIES]);

/** `let x = VALUE` and `$env.X = VALUE`, for one string, number or variable. */
function parseAssignment(reader: SourceReader, stage: Stage): ShellStatementSyntax | undefined {
  const [head] = stage.words;
  const declares = /^(?:let|mut|const)$/.test(head!.bare ?? "");
  const words = declares ? stage.words.slice(1) : stage.words;
  const target = declares ? words[0]?.bare : /^\$env\.[A-Za-z_]\w*$/.exec(head!.source)?.[0];
  if (!declares && (!target || words[1]?.bare !== "=")) return undefined;
  const value = words[2];
  // An unquoted word would be a command to run.
  const literal = value && (value.bare === undefined || /^\d[\w.]*$/.test(value.bare));
  if (words.length !== 3 || !target || words[1]?.bare !== "=" || !literal) reader.unsupported("assignment", stage.start);
  return {
    kind: "assignment", ...reader.slice(stage.start, stage.end), append: false, value,
    name: declares ? `$${target}` : variableName(target),
  };
}

/** `open` and `ls`: the builtins that read something. */
function lowerSource(
  reader: SourceReader,
  stage: Stage,
  name: string,
): { statement: ShellStatementSyntax; flow: Flow; source: "file" | "listing" } | undefined {
  if (name !== "open" && name !== "ls") return undefined;
  const at = reader.slice(stage.start, stage.end);
  const flags = stage.words.slice(1).filter(({ bare }) => bare?.startsWith("-")).map(({ bare }) => bare!);
  const paths = stage.words.slice(1).filter(({ bare }) => !bare?.startsWith("-"));
  const argv = (...words: Array<string | Word>) =>
    command(at, words.map((word) => typeof word === "string" ? literalWord(at, word) : word));

  if (name === "open") {
    const raw = flags.length > 0;
    if (paths.length === 0 || !flags.every((flag) => flag === "-r" || flag === "--raw")) reader.unsupported("open", stage.start);
    const parsed = paths.some(({ source }) =>
      PARSED_EXTENSIONS.has(/\.(\w+)["']?$/.exec(source)?.[1]?.toLowerCase() ?? ""));
    // The extension of `open $x` is only known when it runs.
    const known = paths.every((word) => literalText(word) !== undefined || /\.\w+["']?$/.test(word.source));
    return { statement: argv("cat", "--", ...paths), flow: raw ? "bytes" : parsed || !known ? "table" : "bytes", source: "file" };
  }

  if (!flags.every((flag) =>
    /^-[alsfdmDt]+$/.test(flag) ||
    /^--(?:all|long|short-names|full-paths|du|mime-type|directory|threads)$/.test(flag))) reader.unsupported("ls option", stage.start);
  const hidden = flags.some((flag) => flag === "--all" || /^-[a-zA-Z]*a/.test(flag)) ? ["-a"] : [];
  const globs = paths.filter(({ decoded }) => decoded && "dynamic" in decoded);
  if (globs.length === 0) return { statement: argv("ls", ...hidden, "--", ...paths), flow: "table", source: "listing" };
  // `src/*.rs` and `src/**/*.rs`: one pattern for names, below one directory.
  const [, base, deep, pattern] = /^((?:[^*?]*\/)?)(\*\*\/)?([^/]*)$/.exec(globs[0]!.bare ?? "") ?? [];
  if (paths.length !== 1 || !pattern || pattern.includes("**") || hidden.length > 0) reader.unsupported("glob", stage.start);
  return {
    statement: argv("find", base || ".", ...(deep ? [] : ["-maxdepth", "1"]), "-name", pattern),
    flow: "table",
    source: "listing",
  };
}

function lowerSimple(reader: SourceReader, stage: Stage, name: string): ShellStatementSyntax {
  const at = reader.slice(stage.start, stage.end);
  const args = stage.words.slice(1);
  // `print a b` prints two lines, and `echo a b` a list.
  const arity = name === "pwd" ? args.length === 0 : name === "cd" ? args.length <= 1 : args.length === 1;
  if (!arity || args.some(({ bare }) => bare?.startsWith("-"))) reader.unsupported(name, stage.start);
  if (name === "cd" && args[0]?.source === "-") reader.unsupported("cd option", stage.start);
  return command(at, [literalWord(at, name === "print" ? "echo" : name), ...args]);
}

/** Arguments of external commands are plain text, apart from globs and nu's own redirections. */
function lowerExternal(reader: SourceReader, stage: Stage): ShellStatementSyntax {
  const words: Word[] = [];
  const redirections: ShellRedirectionSyntax[] = [];
  for (let index = 0; index < stage.words.length; index += 1) {
    const word = stage.words[index]!;
    const redirection = word.bare ? REDIRECTIONS[word.bare] : undefined;
    if (!redirection) {
      // `>`, `2>&1` and `&&` are mistakes in nu: arguments, or a parse error.
      if (/[<>]|^&&$/.test(word.bare ?? "")) reader.unsupported("operator", word.span.start);
      words.push(word);
      continue;
    }
    const target = stage.words[index += 1];
    if (!target) reader.invalid("redirection has no target", word.span.start);
    redirections.push({
      kind: "redirection", ...reader.slice(word.span.start, target.span.end),
      redirectionKind: redirection.operator.endsWith(">>") ? "append" : "output",
      operator: redirection.operator, target,
      ...(redirection.fd ? { fileDescriptor: redirection.fd } : {}),
    });
  }
  const name = words[0]!;
  words[0] = literalWord({ source: name.source, span: name.span }, name.bare!.replace(/^\^/, ""));
  return command(reader.slice(stage.start, stage.end), words, { redirections });
}

/** The POSIX command that selects the same lines, if there is one. */
function lineCommand(stage: Stage, wholeFile: boolean): string[] | undefined {
  const [name, ...args] = stage.words;
  const count = args.length === 0 ? 1 : Number(/^\d{1,9}$/.exec(args[0]!.bare ?? "")?.[0] ?? Number.NaN);
  if (args.length <= 1 && !Number.isNaN(count)) {
    switch (name!.bare) {
      case "first": return ["head", "-n", String(count)];
      case "take": return args.length === 1 ? ["head", "-n", String(count)] : undefined;
      case "last": return ["tail", "-n", String(count)];
      case "skip": return ["tail", "-n", `+${count + 1}`];
      case "get": return args.length === 1 ? ["sed", "-n", `${count + 1}p`] : undefined;
    }
  }
  // Searching what is left of a file after a selection stays a query.
  if (!wholeFile) return undefined;
  if (name!.bare === "find" && args.length === 1) {
    const text = args[0]!.bare?.startsWith("-") ? undefined : literalText(args[0]);
    return text ? ["rg", "-F", "--", text] : undefined;
  }
  if (name!.bare === "where" && args.length === 3 && args[0]!.source === "$it" && /^(?:=~|like)$/.test(args[1]!.bare ?? "")) {
    const pattern = literalText(args[2]);
    return pattern ? ["rg", "--", pattern] : undefined;
  }
  return undefined;
}
