import type {
  AbstractShellStream,
  ArgumentSearchPattern,
  CommandAdapterInput,
  CommandAdapterResult,
  DerivedStream,
  FileLineSource,
  FileLinesStream,
  FileSearchPattern,
  LineRange,
  ListEntryType,
  ListFilters,
  ListNamePattern,
  ReadEvent,
  ResultRecordSelection,
  SearchDescription,
  SearchPattern,
  SearchScope,
  ShellCompleteness,
  ShellEffects,
  ShellEvent,
  ShellExecution,
  ShellPath,
  ShellRedirection,
  StreamLineSelection,
  UnknownReason,
} from "./types.ts";
import {
  normalizeLineRanges,
  observedLineRangesFromSelection,
  rememberShellEventOrigin,
  shellEventsFromStream,
} from "./normalize.ts";
import {
  parseGrepOptions,
  parseRipgrepOptions,
  type ParsedSearchOptions,
} from "./search-options.ts";
import { isSimplePathGlob } from "./path-glob.ts";

const EMPTY_STREAM: AbstractShellStream = { type: "empty" };

type PreparedInput = {
  stdin: AbstractShellStream;
  redirectsStdout: boolean;
  completeness: ShellCompleteness;
  effects: ShellEffects;
};

type ParsedSearch = {
  description: SearchDescription;
  events: ShellEvent[];
};

type SearchParseResult =
  | { ok: true; value: ParsedSearch }
  | {
    ok: false;
    reason: Extract<
      UnknownReason,
      "unsupported_option" | "ambiguous_semantics"
    >;
  };

type LineSelector =
  | { kind: "first"; count: number }
  | { kind: "last"; count: number }
  | { kind: "range"; start: number; end: number | null }
  | { kind: "ranges"; ranges: LineRange[] }
  | { kind: "dynamic"; expression: string };

type MutableListFilters = {
  includeGlobs: string[];
  excludeGlobs: string[];
  excludePathPatterns: string[];
  prunedPathPatterns: string[];
  namePatterns: ListNamePattern[];
  namePatternMode?: "any";
  extensions: string[];
  fileTypes: string[];
  excludeFileTypes: string[];
  entryTypes: ListEntryType[];
  minDepth?: number;
  maxDepth?: number;
  hidden?: boolean;
  oneFileSystem?: boolean;
};

/**
 * Interpret the first provenance-preserving command slice. Unknown commands
 * fail closed; callers can still execute them normally.
 */
export function adaptShellCommand(
  input: CommandAdapterInput,
): CommandAdapterResult {
  const prepared = prepareInput(input.stdin, input.redirections);
  const commandValue = input.argv[0];
  if (commandValue !== undefined && typeof commandValue !== "string") {
    return finishPreparedCommand(
      input,
      prepared,
      unknownResult(input, "dynamic_word"),
    );
  }
  if (commandValue === "wc") {
    return finishPreparedCommand(
      input,
      prepared,
      adaptWc(input, input.argv, prepared.stdin),
    );
  }
  if (commandValue === "ls") {
    return finishPreparedCommand(
      input,
      prepared,
      adaptDirectoryList(input, input.argv, commandValue),
    );
  }

  const literal = literalArgv(input);
  if (literal.ok === false) {
    return finishPreparedCommand(
      input,
      prepared,
      unknownResult(input, literal.reason),
    );
  }

  const command = literal.argv[0];
  if (!command) {
    return finishPreparedCommand(
      input,
      prepared,
      result(EMPTY_STREAM, [], "complete", "read_only"),
    );
  }

  let adapted: CommandAdapterResult;
  switch (command) {
    case "cat":
      adapted = adaptCat(input, literal.argv, prepared.stdin);
      break;
    case "head":
      adapted = adaptHeadTail(input, literal.argv, prepared.stdin, false);
      break;
    case "tail":
      adapted = adaptHeadTail(input, literal.argv, prepared.stdin, true);
      break;
    case "sed":
      adapted = adaptSed(input, literal.argv, prepared.stdin);
      break;
    case "rg":
      adapted = literal.argv.includes("--files")
        ? adaptRipgrepFiles(input, literal.argv)
        : adaptSearch(input, literal.argv, prepared.stdin, "rg");
      break;
    case "grep":
    case "egrep":
    case "fgrep":
      adapted = adaptSearch(input, literal.argv, prepared.stdin, command);
      break;
    case "git":
      adapted = adaptGit(input, literal.argv, prepared.stdin);
      break;
    case "eza":
    case "exa":
      adapted = adaptDirectoryList(input, literal.argv, command);
      break;
    case "tree":
      adapted = adaptTree(input, literal.argv);
      break;
    case "find":
      adapted = adaptFind(input, literal.argv);
      break;
    case "fd":
      adapted = adaptFd(input, literal.argv);
      break;
    case "du":
      adapted = adaptDu(input, literal.argv);
      break;
    case "bat":
    case "batcat":
      adapted = adaptBat(input, literal.argv, prepared.stdin);
      break;
    case "less":
      adapted = adaptLess(input, literal.argv, prepared.stdin);
      break;
    case "more":
      adapted = adaptMore(input, literal.argv, prepared.stdin);
      break;
    case "nl":
      adapted = adaptNl(input, literal.argv, prepared.stdin);
      break;
    case "cut":
      adapted = adaptCut(input, literal.argv, prepared.stdin);
      break;
    case "sort":
      adapted = adaptSort(input, literal.argv, prepared.stdin);
      break;
    case "uniq":
      adapted = adaptUniq(input, literal.argv, prepared.stdin);
      break;
    case "tee":
      adapted = adaptTee(input, literal.argv, prepared.stdin);
      break;
    case "awk":
      adapted = adaptAwk(input, literal.argv, prepared.stdin);
      break;
    case "echo":
      adapted = adaptEcho(input, literal.argv);
      break;
    case "printf":
      adapted = adaptPrintf(input, literal.argv);
      break;
    case "env":
      adapted = adaptEnv(input, literal.argv, prepared.stdin);
      break;
    case "pwd":
      adapted = adaptPwd(input, literal.argv);
      break;
    case "true":
    case "false":
    case ":":
      adapted = result(EMPTY_STREAM, [], "complete", "read_only");
      break;
    default:
      adapted = unknownResult(input, "unsupported_command");
      break;
  }

  return finishPreparedCommand(input, prepared, adapted);
}

/**
 * Agents use echo for blank lines, separators, and plain headings between
 * reads. Bash's builtin echo takes only leading `-[neE]+` words as options and
 * expands backslashes only under `xpg_echo`, which this static view cannot
 * see; every other literal word is printed as is.
 */
function adaptEcho(
  input: CommandAdapterInput,
  argv: string[],
): CommandAdapterResult {
  const args = argv.slice(1);
  if (
    input.pipelineStage ||
    /^-[neE]+$/.test(args[0] ?? "") ||
    args.some((arg) => arg.includes("\\"))
  ) {
    return unknownResult(input, "ambiguous_semantics");
  }
  return printedText(input, `${args.join(" ")}\n`);
}

/**
 * Whitespace and punctuation-only lines (`----`, `====`, `###`) only space
 * out the real output. They are neutral for the summary and never become
 * section headings.
 */
function printedText(
  input: CommandAdapterInput,
  text: string,
): CommandAdapterResult {
  if (/^[\s\p{P}\p{S}]*$/u.test(text)) {
    return result(EMPTY_STREAM, [], "complete", "read_only");
  }
  return result(EMPTY_STREAM, [{
    kind: "print",
    text,
    execution: input.execution,
    certainty: "exact",
  }], "complete", "read_only");
}

/**
 * Decode the narrow printf form agents use for literal section headings.
 *
 * Support either a self-contained format or one exact `%s` substitution.
 * Pipeline use stays conservative because later stages may transform the
 * marker before it reaches stdout.
 */
function adaptPrintf(
  input: CommandAdapterInput,
  argv: string[],
): CommandAdapterResult {
  if (input.pipelineStage) return unknownResult(input, "ambiguous_semantics");

  const args = argv.slice(1);
  if (args[0] === "--") args.shift();
  if (args.length < 1 || args.length > 2) {
    return unknownResult(input, "ambiguous_semantics");
  }

  const text = decodeLiteralPrintfFormat(args[0]!, args[1]);
  if (text === undefined) return unknownResult(input, "ambiguous_semantics");
  if (text.trim().length > 0 && !text.endsWith("\n")) {
    return unknownResult(input, "ambiguous_semantics");
  }
  return printedText(input, text);
}

function decodeLiteralPrintfFormat(
  format: string,
  substitution: string | undefined,
): string | undefined {
  let output = "";
  let substituted = false;

  for (let index = 0; index < format.length; index += 1) {
    const char = format[index]!;
    if (char === "%") {
      const conversion = format[index + 1];
      if (conversion === "%") {
        output += "%";
        index += 1;
        continue;
      }
      if (
        conversion === "s" &&
        substitution !== undefined &&
        !substituted
      ) {
        output += substitution;
        substituted = true;
        index += 1;
        continue;
      }
      return undefined;
    }
    if (char !== "\\") {
      output += char;
      continue;
    }

    const escaped = format[index + 1];
    if (escaped === undefined) return undefined;
    switch (escaped) {
      case "\\":
        output += "\\";
        break;
      case "n":
        output += "\n";
        break;
      case "r":
        output += "\r";
        break;
      case "t":
        output += "\t";
        break;
      default:
        return undefined;
    }
    index += 1;
  }

  if (substituted !== (substitution !== undefined)) return undefined;
  return output;
}

function adaptPwd(
  input: CommandAdapterInput,
  argv: string[],
): CommandAdapterResult {
  if (input.pipelineStage || argv.length !== 1) {
    return unknownResult(input, "ambiguous_semantics");
  }
  // `pwd` does not change the state used to resolve later paths. Treat it as
  // a neutral command so surrounding reads can still be summarized, but do
  // not invent a non-read action in the exploration tree.
  return result(EMPTY_STREAM, [], "complete", "read_only");
}

/**
 * A bare `env` reads the command environment and writes it to stdout.
 *
 * Reject options, assignments, command operands, and piped input. Those forms
 * can modify the reported environment, execute another command, or obscure an
 * upstream read.
 */
function adaptEnv(
  input: CommandAdapterInput,
  argv: string[],
  stdin: AbstractShellStream,
): CommandAdapterResult {
  if (argv.length !== 1 || stdin.type !== "empty") {
    return unknownResult(input, "ambiguous_semantics");
  }
  return result({ type: "environment" }, [], "complete", "read_only");
}

function finishPreparedCommand(
  input: CommandAdapterInput,
  prepared: PreparedInput,
  adapted: CommandAdapterResult,
): CommandAdapterResult {
  const redirectedEvents = prepared.redirectsStdout
    ? shellEventsFromStream(adapted.stdout, input.execution, input.state)
    : [];
  return {
    stdout: prepared.redirectsStdout ? EMPTY_STREAM : adapted.stdout,
    events: rememberShellEventOrigin(
      [...adapted.events, ...redirectedEvents],
      input.state,
    ),
    completeness: combineCompleteness(prepared.completeness, adapted.completeness),
    effects: combineEffects(prepared.effects, adapted.effects),
  };
}

function adaptCat(
  input: CommandAdapterInput,
  argv: string[],
  stdin: AbstractShellStream,
): CommandAdapterResult {
  const files: string[] = [];
  let afterDoubleDash = false;

  for (const arg of argv.slice(1)) {
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-") && arg !== "-") {
      if (/^-[AbenstuvET]+$/.test(arg) || [
        "--number",
        "--number-nonblank",
        "--show-all",
        "--show-ends",
        "--show-nonprinting",
        "--show-tabs",
        "--squeeze-blank",
      ].includes(arg)) {
        continue;
      }
      return unknownResult(input, "unsupported_option");
    }
    files.push(arg);
  }

  const streams = files.map((file) =>
    file === "-"
      ? stdin
      : fileStream(file)
  );
  if (streams.length === 0) streams.push(stdin);
  const combined = streams.length === 1
    ? streams[0]
    : concatenateFileStreams(streams);
  if (!combined) return unknownResult(input, "ambiguous_semantics");
  return result(combined, [], "complete", "read_only");
}

function adaptHeadTail(
  input: CommandAdapterInput,
  argv: string[],
  stdin: AbstractShellStream,
  tail: boolean,
): CommandAdapterResult {
  let selector: LineSelector = tail
    ? { kind: "last", count: 10 }
    : { kind: "first", count: 10 };
  const files: string[] = [];
  let afterDoubleDash = false;

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg === "--lines") {
      const value = argv[index + 1];
      if (value === undefined) return unknownResult(input, "unsupported_option");
      const parsed = parseHeadTailCount(value, tail);
      if (!parsed) return unknownResult(input, "unsupported_option");
      selector = parsed;
      index += 1;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("--lines=")) {
      const parsed = parseHeadTailCount(arg.slice("--lines=".length), tail);
      if (!parsed) return unknownResult(input, "unsupported_option");
      selector = parsed;
      continue;
    }
    if (!afterDoubleDash && /^-\d+$/.test(arg)) {
      const parsed = parseHeadTailCount(arg.slice(1), tail);
      if (!parsed) return unknownResult(input, "unsupported_option");
      selector = parsed;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-") && arg !== "-") {
      if (arg === "--quiet" || arg === "--silent" || arg === "--verbose") {
        continue;
      }
      if (arg.startsWith("--")) return unknownResult(input, "unsupported_option");

      const cluster = arg.slice(1);
      let consumedNext = 0;
      for (let offset = 0; offset < cluster.length; offset += 1) {
        const flag = cluster[offset]!;
        if (flag === "q" || flag === "v") continue;
        if (flag !== "n") return unknownResult(input, "unsupported_option");

        const attached = cluster.slice(offset + 1);
        const value = attached || argv[index + 1];
        if (value === undefined) return unknownResult(input, "unsupported_option");
        const parsed = parseHeadTailCount(value, tail);
        if (!parsed) return unknownResult(input, "unsupported_option");
        selector = parsed;
        consumedNext = attached ? 0 : 1;
        offset = cluster.length;
      }
      index += consumedNext;
      continue;
    }
    files.push(arg);
  }

  const source = files.length > 0
    ? concatenateFileStreams(files.map((file) => file === "-" ? stdin : fileStream(file)))
    : stdin;
  if (!source) return unknownResult(input, "ambiguous_semantics");
  const selected = selectStream(source, selector, files.length > 0);
  if (!selected) return unknownResult(input, "ambiguous_semantics");
  return result(selected, [], "complete", "read_only");
}

function adaptSed(
  input: CommandAdapterInput,
  argv: string[],
  stdin: AbstractShellStream,
): CommandAdapterResult {
  let quiet = false;
  const scripts: string[] = [];
  const files: string[] = [];
  let sawScript = false;
  let afterDoubleDash = false;

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && (arg === "-n" || arg === "--quiet" || arg === "--silent")) {
      quiet = true;
      continue;
    }
    if (!afterDoubleDash && (arg === "--regexp-extended" || arg === "--unbuffered")) {
      continue;
    }
    if (!afterDoubleDash && arg === "--expression") {
      const script = argv[index + 1];
      if (script === undefined) return unknownResult(input, "unsupported_option");
      scripts.push(script);
      sawScript = true;
      index += 1;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("--expression=")) {
      scripts.push(arg.slice("--expression=".length));
      sawScript = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-") && arg !== "-") {
      if (arg.startsWith("--")) return unknownResult(input, "unsupported_option");

      const cluster = arg.slice(1);
      let consumedNext = 0;
      for (let offset = 0; offset < cluster.length; offset += 1) {
        const flag = cluster[offset]!;
        if (flag === "n") {
          quiet = true;
          continue;
        }
        if (flag === "E" || flag === "r" || flag === "u") continue;
        if (flag !== "e") return unknownResult(input, "unsupported_option");

        const attached = cluster.slice(offset + 1);
        const script = attached || argv[index + 1];
        if (script === undefined) return unknownResult(input, "unsupported_option");
        scripts.push(script);
        sawScript = true;
        consumedNext = attached ? 0 : 1;
        offset = cluster.length;
      }
      index += consumedNext;
      continue;
    }
    if (!sawScript) {
      scripts.push(arg);
      sawScript = true;
    } else {
      files.push(arg);
    }
  }

  const source = files.length > 0
    ? concatenateFileStreams(files.map((file) => fileStream(file)))
    : stdin;
  if (!source) return unknownResult(input, "ambiguous_semantics");

  if (!quiet && scripts.length === 1 && isSafeSedSubstitution(scripts[0]!)) {
    return result(source, [], "complete", "read_only");
  }
  if (!quiet || scripts.length !== 1) return unknownResult(input, "ambiguous_semantics");
  const selector = parseSedPrintSelector(scripts[0]!);
  if (!selector) return unknownResult(input, "ambiguous_semantics");

  const selected = selectStream(source, selector);
  if (!selected) return unknownResult(input, "ambiguous_semantics");
  return result(selected, [], "complete", "read_only");
}

function adaptSearch(
  input: CommandAdapterInput,
  argv: string[],
  stdin: AbstractShellStream,
  tool: "rg" | "grep" | "egrep" | "fgrep",
): CommandAdapterResult {
  if (stdin.type === "file_paths") {
    const options = tool === "rg"
      ? parseRipgrepOptions(argv)
      : parseGrepOptions(argv, tool);
    if (options.ok === false) return unknownResult(input, options.reason);
    if (options.value.operands.length === 0) {
      return tool === "rg"
        ? adaptRipgrepPathFilter(input, argv, stdin, options.value)
        : unknownResult(input, "ambiguous_semantics");
    }
  }

  const parsed = tool === "rg"
    ? parseRipgrep(input, argv, stdin)
    : parseGrep(input, argv, stdin, tool);
  if (parsed.ok === false) return unknownResult(input, parsed.reason);
  return result(
    { type: "search_results", search: parsed.value.description },
    parsed.value.events,
    "complete",
    "read_only",
  );
}

function adaptRipgrepPathFilter(
  input: CommandAdapterInput,
  argv: string[],
  stdin: Extract<AbstractShellStream, { type: "file_paths" }>,
  options: ParsedSearchOptions,
): CommandAdapterResult {
  if (
    stdin.pathRecords !== true ||
    stdin.resultRecords !== undefined ||
    !isNarrowRipgrepPathFilterArgv(argv) ||
    options.patterns.length !== 1 ||
    options.patterns[0]?.source !== "argument" ||
    options.operands.length !== 0 ||
    options.filters !== undefined ||
    options.context !== undefined ||
    options.maxResultsPerFile !== undefined ||
    options.recursive ||
    (
      stdin.filters?.namePatternMode === "any" &&
      (stdin.filters.namePatterns?.length ?? 0) > 0
    )
  ) {
    return unknownResult(input, "ambiguous_semantics");
  }

  const pattern: ListNamePattern = {
    text: options.patterns[0].value,
    syntax: options.syntax,
    target: "path",
    caseSensitive: !ripgrepPathFilterIgnoresCase(argv),
  };
  const filters: ListFilters = {
    ...stdin.filters,
    namePatterns: [
      ...(stdin.filters?.namePatterns ?? []),
      pattern,
    ],
  };
  return result({
    ...stdin,
    filters,
  }, [], "complete", "read_only");
}

function isNarrowRipgrepPathFilterArgv(argv: string[]): boolean {
  let afterDoubleDash = false;
  for (const arg of argv.slice(1)) {
    if (afterDoubleDash) continue;
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!arg.startsWith("-") || arg === "-") continue;
    if (/^-[iF]+$/.test(arg)) continue;
    if (arg === "--ignore-case" || arg === "--fixed-strings") continue;
    return false;
  }
  return true;
}

function ripgrepPathFilterIgnoresCase(argv: string[]): boolean {
  let afterDoubleDash = false;
  for (const arg of argv.slice(1)) {
    if (afterDoubleDash) continue;
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg === "--ignore-case") return true;
    if (/^-[iF]+$/.test(arg) && arg.includes("i")) return true;
  }
  return false;
}

function parseRipgrep(
  input: CommandAdapterInput,
  argv: string[],
  stdin: AbstractShellStream,
): SearchParseResult {
  const parsed = parseRipgrepOptions(argv);
  if (parsed.ok === false) return parsed;
  const options = parsed.value;
  if (stdin.type === "environment" && options.operands.length > 0) {
    return { ok: false, reason: "ambiguous_semantics" };
  }
  const patternFiles = patternFilePaths(options);
  const description: SearchDescription = {
    tool: "rg",
    patterns: searchPatterns(options),
    scope: searchScopes(
      options.operands,
      stdin,
      "file",
      [literalScope(".", "directory")],
    ),
    ...(stdin.type === "environment" ? { domain: "environment" as const } : {}),
    ...(options.filters ? { filters: options.filters } : {}),
    ...(options.context ? { context: options.context } : {}),
    ...(options.maxResultsPerFile === undefined
      ? {}
      : { maxResultsPerFile: options.maxResultsPerFile }),
  };

  return {
    ok: true,
    value: {
      description,
      events: patternFileReadEvents(patternFiles, input.execution),
    },
  };
}

function parseGrep(
  input: CommandAdapterInput,
  argv: string[],
  stdin: AbstractShellStream,
  tool: "grep" | "egrep" | "fgrep",
): SearchParseResult {
  const parsed = parseGrepOptions(argv, tool);
  if (parsed.ok === false) return parsed;
  const options = parsed.value;
  if (
    stdin.type === "environment" &&
    (options.operands.length > 0 || options.recursive)
  ) {
    return { ok: false, reason: "ambiguous_semantics" };
  }
  const patternFiles = patternFilePaths(options);
  const description: SearchDescription = {
    tool: "grep",
    patterns: searchPatterns(options),
    scope: searchScopes(
      options.operands,
      stdin,
      options.recursive ? "directory" : "file",
      options.recursive ? [literalScope(".", "directory")] : [],
    ),
    ...(stdin.type === "environment" ? { domain: "environment" as const } : {}),
    ...(options.filters ? { filters: options.filters } : {}),
    ...(options.context ? { context: options.context } : {}),
    ...(options.maxResultsPerFile === undefined
      ? {}
      : { maxResultsPerFile: options.maxResultsPerFile }),
  };

  return {
    ok: true,
    value: {
      description,
      events: patternFileReadEvents(patternFiles, input.execution),
    },
  };
}

function adaptRipgrepFiles(
  input: CommandAdapterInput,
  argv: string[],
): CommandAdapterResult {
  const filters = mutableListFilters();
  const paths: string[] = [];
  let sawFiles = false;
  let unrestricted = 0;
  let afterDoubleDash = false;

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (afterDoubleDash) {
      paths.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg === "--files") {
      sawFiles = true;
      continue;
    }
    if (arg === "--hidden") {
      filters.hidden = true;
      continue;
    }
    if (arg === "--no-hidden") {
      filters.hidden = false;
      continue;
    }
    if (arg === "--unrestricted") {
      unrestricted += 1;
      if (unrestricted >= 2) filters.hidden = true;
      continue;
    }
    if (arg === "-u" || /^-u{2,3}$/.test(arg)) {
      unrestricted += arg.length - 1;
      if (unrestricted >= 2) filters.hidden = true;
      continue;
    }

    const glob = takeOptionValue(argv, index, arg, ["-g", "--glob", "--iglob"]);
    if (glob) {
      addListGlob(filters, glob.value);
      index += glob.consumed;
      continue;
    }
    const depth = takeOptionValue(argv, index, arg, ["-d", "--max-depth", "--maxdepth"]);
    if (depth) {
      const value = nonNegativeInteger(depth.value);
      if (value === undefined) return unknownResult(input, "unsupported_option");
      filters.maxDepth = value;
      index += depth.consumed;
      continue;
    }
    const fileType = takeOptionValue(argv, index, arg, ["-t", "--type"]);
    if (fileType) {
      if (fileType.value.length === 0) return unknownResult(input, "unsupported_option");
      filters.fileTypes.push(fileType.value);
      index += fileType.consumed;
      continue;
    }
    const excludedType = takeOptionValue(argv, index, arg, ["-T", "--type-not"]);
    if (excludedType) {
      if (excludedType.value.length === 0) return unknownResult(input, "unsupported_option");
      filters.excludeFileTypes.push(excludedType.value);
      index += excludedType.consumed;
      continue;
    }

    if ([
      "--follow",
      "--no-ignore",
      "--no-ignore-dot",
      "--no-ignore-exclude",
      "--no-ignore-global",
      "--no-ignore-parent",
      "--no-ignore-vcs",
      "--no-messages",
      "--no-require-git",
      "--one-file-system",
      "--sort-files",
      "--null",
    ].includes(arg)) {
      continue;
    }

    const ignoredValue = takeOptionValue(
      argv,
      index,
      arg,
      ["--color", "--sort", "--sortr", "--threads", "--path-separator"],
    );
    if (ignoredValue) {
      index += ignoredValue.consumed;
      continue;
    }
    if (arg.startsWith("-")) return unknownResult(input, "unsupported_option");
    paths.push(arg);
  }

  if (!sawFiles) return unknownResult(input, "ambiguous_semantics");
  return listResult("rg", paths, filters, "directory");
}

function adaptGit(
  input: CommandAdapterInput,
  argv: string[],
  stdin: AbstractShellStream,
): CommandAdapterResult {
  const subcommand = argv[1];
  if (subcommand === "grep") {
    const normalized = normalizeGitGrepArgs(argv.slice(2));
    if (!normalized) return unknownResult(input, "ambiguous_semantics");
    const parsed = parseGrepOptions(["grep", ...normalized], "grep");
    if (parsed.ok === false) return unknownResult(input, parsed.reason);
    const options = parsed.value;
    const patternFiles = patternFilePaths(options);
    const search: SearchDescription = {
      tool: "git grep",
      patterns: searchPatterns(options),
      scope: searchScopes(
        options.operands,
        stdin,
        "unknown",
        [literalScope(".", "directory")],
      ),
      ...(options.filters ? { filters: options.filters } : {}),
      ...(options.context ? { context: options.context } : {}),
      ...(options.maxResultsPerFile === undefined
        ? {}
        : { maxResultsPerFile: options.maxResultsPerFile }),
    };
    return result(
      { type: "search_results", search },
      patternFileReadEvents(patternFiles, input.execution),
      "complete",
      "read_only",
    );
  }

  if (subcommand === "ls-files") {
    return adaptGitLsFiles(input, argv.slice(2));
  }
  return unknownResult(input, "unsupported_command");
}

function normalizeGitGrepArgs(args: string[]): string[] | undefined {
  const normalized: string[] = [];
  let afterDoubleDash = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (afterDoubleDash) {
      normalized.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      normalized.push(arg);
      continue;
    }
    if (["--and", "--or", "--not", "(", ")"].includes(arg)) return undefined;
    if ([
      "--cached",
      "--no-index",
      "--untracked",
      "--exclude-standard",
      "--recurse-submodules",
      "--break",
      "--heading",
      "--full-name",
      "--column",
    ].includes(arg)) {
      continue;
    }
    const ignored = takeOptionValue(args, index, arg, [
      "--threads",
      "--parent-basename",
    ]);
    if (ignored) {
      index += ignored.consumed;
      continue;
    }
    normalized.push(arg);
  }
  return normalized;
}

function adaptGitLsFiles(
  input: CommandAdapterInput,
  args: string[],
): CommandAdapterResult {
  const filters = mutableListFilters();
  const paths: string[] = [];
  let afterDoubleDash = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (afterDoubleDash) {
      paths.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (
      /^-[cdmoikustvzf]+$/.test(arg)
      || [
        "--cached",
        "--deleted",
        "--modified",
        "--others",
        "--ignored",
        "--stage",
        "--killed",
        "--unmerged",
        "--resolve-undo",
        "--directory",
        "--empty-directory",
        "--full-name",
        "--recurse-submodules",
        "--error-unmatch",
        "--deduplicate",
        "--sparse",
        "--exclude-standard",
      ].includes(arg)
    ) {
      continue;
    }

    const exclude = takeOptionValue(args, index, arg, [
      "-x",
      "--exclude",
      "--exclude-per-directory",
    ]);
    if (exclude) {
      filters.excludeGlobs.push(exclude.value);
      index += exclude.consumed;
      continue;
    }
    if (
      isOptionNamed(arg, "-X")
      || isOptionNamed(arg, "--exclude-from")
      || isOptionNamed(arg, "--pathspec-from-file")
      || isOptionNamed(arg, "--pathspec-file-nul")
    ) {
      return unknownResult(input, "ambiguous_semantics");
    }
    const ignoredValue = takeOptionValue(
      args,
      index,
      arg,
      ["--with-tree", "--abbrev", "--format"],
    );
    if (ignoredValue) {
      index += ignoredValue.consumed;
      continue;
    }
    if (arg.startsWith("-")) return unknownResult(input, "unsupported_option");
    paths.push(arg);
  }

  return listResult("git ls-files", paths, filters, "unknown");
}

function adaptDirectoryList(
  input: CommandAdapterInput,
  argv: ShellPath[],
  tool: "ls" | "eza" | "exa",
): CommandAdapterResult {
  const filters = mutableListFilters();
  const paths: ShellPath[] = [];
  let afterDoubleDash = false;

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (typeof arg !== "string") {
      // Only operands may stay symbolic; option values are consumed below.
      if (!isSimplePathGlob(arg)) return unknownResult(input, "dynamic_word");
      paths.push(arg);
      continue;
    }
    if (afterDoubleDash) {
      paths.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const option = longOptionName(arg);
      if (option === "--all" || option === "--almost-all") {
        if (arg.includes("=")) return unknownResult(input, "unsupported_option");
        filters.hidden = true;
        continue;
      }
      if (option === "--tree" && tool !== "ls") {
        if (arg.includes("=")) return unknownResult(input, "unsupported_option");
        continue;
      }
      const exclude = takeOptionValue(argv, index, arg, [
        "--hide",
        "--ignore",
        "--ignore-glob",
      ]);
      if (exclude) {
        filters.excludeGlobs.push(exclude.value);
        index += exclude.consumed;
        continue;
      }
      const depth = tool === "ls"
        ? undefined
        : takeOptionValue(argv, index, arg, ["--level"]);
      if (depth) {
        const value = nonNegativeInteger(depth.value);
        if (value === undefined) return unknownResult(input, "unsupported_option");
        filters.maxDepth = value;
        index += depth.consumed;
        continue;
      }
      if (directoryListBooleanLongOption(option, tool)) {
        if (arg.includes("=")) return unknownResult(input, "unsupported_option");
        continue;
      }
      const ignored = takeOptionValue(
        argv,
        index,
        arg,
        directoryListValueLongOptions(tool),
        new Set(["--color", "--icons", "--hyperlink"]),
      );
      if (ignored) {
        index += ignored.consumed;
        continue;
      }
      return unknownResult(input, "unsupported_option");
    }
    if (arg.startsWith("-") && arg !== "-") {
      const cluster = arg.slice(1);
      let consumedNext = 0;
      for (let offset = 0; offset < cluster.length; offset += 1) {
        const flag = cluster[offset]!;
        if (flag === "a" || flag === "A") {
          filters.hidden = true;
          continue;
        }
        const takesValue = tool === "ls"
          ? "IwT".includes(flag)
          : "IL".includes(flag);
        if (takesValue) {
          const attached = cluster.slice(offset + 1);
          const value = attached || argv[index + 1];
          if (value === undefined) return unknownResult(input, "unsupported_option");
          if (typeof value !== "string") return unknownResult(input, "dynamic_word");
          if (flag === "I") filters.excludeGlobs.push(value);
          if (flag === "L" && tool !== "ls") {
            const depth = nonNegativeInteger(value);
            if (depth === undefined) return unknownResult(input, "unsupported_option");
            filters.maxDepth = depth;
          }
          consumedNext = attached ? 0 : 1;
          offset = cluster.length;
          break;
        }
        if (!directoryListBooleanShortOption(flag, tool)) {
          return unknownResult(input, "unsupported_option");
        }
      }
      index += consumedNext;
      continue;
    }
    paths.push(arg);
  }

  return listResult(tool, paths, filters, "unknown");
}

function adaptTree(
  input: CommandAdapterInput,
  argv: string[],
): CommandAdapterResult {
  const filters = mutableListFilters();
  const paths: string[] = [];
  let afterDoubleDash = false;

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (afterDoubleDash) {
      paths.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const option = longOptionName(arg);
      if (option === "--prune" || option === "--dirsfirst" || option === "--filesfirst"
        || option === "--noreport" || option === "--filelimit") {
        if (option === "--filelimit") {
          const value = takeOptionValue(argv, index, arg, ["--filelimit"]);
          if (!value || nonNegativeInteger(value.value) === undefined) {
            return unknownResult(input, "unsupported_option");
          }
          index += value.consumed;
        } else if (arg.includes("=")) {
          return unknownResult(input, "unsupported_option");
        }
        continue;
      }
      const ignored = takeOptionValue(argv, index, arg, [
        "--charset",
        "--sort",
        "--timefmt",
      ]);
      if (ignored) {
        index += ignored.consumed;
        continue;
      }
      return unknownResult(input, "unsupported_option");
    }
    if (arg.startsWith("-") && arg !== "-") {
      const cluster = arg.slice(1);
      let consumedNext = 0;
      for (let offset = 0; offset < cluster.length; offset += 1) {
        const flag = cluster[offset]!;
        if (flag === "a") {
          filters.hidden = true;
          continue;
        }
        if ("dfilnpqrstuxACDFJQNS".includes(flag)) continue;
        if ("LPI".includes(flag)) {
          const attached = cluster.slice(offset + 1);
          const value = attached || argv[index + 1];
          if (value === undefined) return unknownResult(input, "unsupported_option");
          if (flag === "L") {
            const depth = nonNegativeInteger(value);
            if (depth === undefined) return unknownResult(input, "unsupported_option");
            filters.maxDepth = depth;
          } else if (flag === "P") {
            filters.namePatterns.push({
              text: value,
              syntax: "glob",
              target: "name",
            });
          } else {
            filters.excludeGlobs.push(value);
          }
          consumedNext = attached ? 0 : 1;
          offset = cluster.length;
          break;
        }
        if (flag === "o" || flag === "H") {
          return unknownResult(input, "ambiguous_semantics");
        }
        return unknownResult(input, "unsupported_option");
      }
      index += consumedNext;
      continue;
    }
    paths.push(arg);
  }

  return listResult("tree", paths, filters, "directory");
}

function adaptFind(
  input: CommandAdapterInput,
  argv: string[],
): CommandAdapterResult {
  const filters = mutableListFilters();
  const paths: string[] = [];
  let index = 1;
  let afterDoubleDash = false;
  let groupDepth = 0;
  let pendingNameAlternative = false;
  let sawNameAlternative = false;
  let sawOutputAction = false;
  let pathRecords = true;

  for (; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && (arg.startsWith("-") || ["!", "(", ")", ","].includes(arg))) break;
    paths.push(arg);
  }

  for (; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (
      (arg === "-path" || arg === "-wholename") &&
      argv[index + 1] !== undefined &&
      argv[index + 2] === "-prune" &&
      (argv[index + 3] === "-o" || argv[index + 3] === "-or")
    ) {
      if (pendingNameAlternative || groupDepth > 0) {
        return unknownResult(input, "ambiguous_semantics");
      }
      filters.prunedPathPatterns.push(argv[index + 1]!);
      index += 3;
      continue;
    }
    if ([
      "-delete",
      "-exec",
      "-execdir",
      "-ok",
      "-okdir",
      "-fprint",
      "-fprint0",
      "-fprintf",
      "-fls",
    ].includes(arg)) {
      return unknownResult(input, "ambiguous_semantics");
    }
    if (arg === "-a" || arg === "-and") {
      if (pendingNameAlternative || groupDepth > 0) {
        return unknownResult(input, "ambiguous_semantics");
      }
      continue;
    }
    if (arg === "-print") {
      if (pendingNameAlternative || groupDepth > 0) {
        return unknownResult(input, "ambiguous_semantics");
      }
      sawOutputAction = true;
      continue;
    }
    if (arg === "-print0" || arg === "-ls") {
      if (pendingNameAlternative || groupDepth > 0) {
        return unknownResult(input, "ambiguous_semantics");
      }
      sawOutputAction = true;
      pathRecords = false;
      continue;
    }
    if (arg === "(") {
      if (pendingNameAlternative || groupDepth > 0) {
        return unknownResult(input, "ambiguous_semantics");
      }
      groupDepth = 1;
      continue;
    }
    if (arg === ")") {
      if (groupDepth === 0 || pendingNameAlternative) {
        return unknownResult(input, "ambiguous_semantics");
      }
      groupDepth -= 1;
      continue;
    }
    if (arg === "-o" || arg === "-or") {
      if (
        groupDepth !== 1 ||
        filters.namePatterns.length === 0 ||
        pendingNameAlternative
      ) {
        return unknownResult(input, "ambiguous_semantics");
      }
      pendingNameAlternative = true;
      sawNameAlternative = true;
      continue;
    }
    if (
      arg === "-not" &&
      argv[index + 1] === "-path" &&
      argv[index + 2] !== undefined
    ) {
      if (pendingNameAlternative || groupDepth > 0 || sawOutputAction) {
        return unknownResult(input, "ambiguous_semantics");
      }
      filters.excludePathPatterns.push(argv[index + 2]!);
      index += 2;
      continue;
    }
    if (arg === "!" || arg === "-not" || arg === ",") {
      return unknownResult(input, "ambiguous_semantics");
    }
    if (arg === "-xdev" || arg === "-mount") {
      if (pendingNameAlternative || groupDepth > 0) {
        return unknownResult(input, "ambiguous_semantics");
      }
      filters.oneFileSystem = true;
      continue;
    }
    if (arg === "-name" || arg === "-iname" || arg === "-path" || arg === "-ipath"
      || arg === "-regex" || arg === "-iregex") {
      const value = argv[index + 1];
      if (value === undefined) return unknownResult(input, "unsupported_option");
      if (filters.namePatterns.length > 0 && !pendingNameAlternative) {
        return unknownResult(input, "ambiguous_semantics");
      }
      filters.namePatterns.push({
        text: value,
        syntax: arg.endsWith("regex") ? "regex" : "glob",
        target: arg.includes("path") || arg.includes("regex") ? "path" : "name",
        caseSensitive: !arg.startsWith("-i"),
      });
      pendingNameAlternative = false;
      index += 1;
      continue;
    }
    if (arg === "-maxdepth" || arg === "-mindepth") {
      if (pendingNameAlternative || groupDepth > 0) {
        return unknownResult(input, "ambiguous_semantics");
      }
      const value = nonNegativeInteger(argv[index + 1]);
      if (value === undefined) return unknownResult(input, "unsupported_option");
      if (arg === "-maxdepth") filters.maxDepth = value;
      else filters.minDepth = value;
      index += 1;
      continue;
    }
    if (arg === "-type") {
      if (pendingNameAlternative || groupDepth > 0) {
        return unknownResult(input, "ambiguous_semantics");
      }
      const type = findEntryType(argv[index + 1]);
      if (!type) return unknownResult(input, "unsupported_option");
      if (filters.entryTypes.length > 0) {
        return unknownResult(input, "ambiguous_semantics");
      }
      filters.entryTypes.push(type);
      index += 1;
      continue;
    }
    if (arg === "-printf") {
      if (pendingNameAlternative || groupDepth > 0) {
        return unknownResult(input, "ambiguous_semantics");
      }
      const format = argv[index + 1];
      if (format === undefined) return unknownResult(input, "unsupported_option");
      sawOutputAction = true;
      pathRecords &&= format === String.raw`%p\n`;
      index += 1;
      continue;
    }
    return unknownResult(input, "unsupported_option");
  }

  if (groupDepth !== 0 || pendingNameAlternative) {
    return unknownResult(input, "ambiguous_semantics");
  }
  if (sawNameAlternative) filters.namePatternMode = "any";
  return listResult("find", paths, filters, "directory", pathRecords);
}

function adaptFd(
  input: CommandAdapterInput,
  argv: string[],
): CommandAdapterResult {
  const filters = mutableListFilters();
  const operands: string[] = [];
  const searchPaths: string[] = [];
  let syntax: ListNamePattern["syntax"] = "regex";
  let caseSensitive: boolean | undefined;
  let afterDoubleDash = false;

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (afterDoubleDash) {
      operands.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (["-x", "-X", "--exec", "--exec-batch"].some((option) =>
      arg === option || arg.startsWith(`${option}=`)
    )) {
      return unknownResult(input, "ambiguous_semantics");
    }
    if (arg === "-H" || arg === "--hidden") {
      filters.hidden = true;
      continue;
    }
    if (arg === "-g" || arg === "--glob") {
      syntax = "glob";
      continue;
    }
    if (arg === "-F" || arg === "--fixed-strings") {
      syntax = "fixed";
      continue;
    }
    if (arg === "-s" || arg === "--case-sensitive") {
      caseSensitive = true;
      continue;
    }
    if (arg === "-i" || arg === "--ignore-case") {
      caseSensitive = false;
      continue;
    }
    if ([
      "-I",
      "--no-ignore",
      "-L",
      "--follow",
      "-a",
      "--absolute-path",
      "-0",
      "--print0",
      "-p",
      "--full-path",
      "--strip-cwd-prefix",
      "--one-file-system",
      "--quiet",
    ].includes(arg)) {
      continue;
    }

    const extension = takeOptionValue(argv, index, arg, ["-e", "--extension"]);
    if (extension) {
      if (extension.value.length === 0) return unknownResult(input, "unsupported_option");
      filters.extensions.push(extension.value);
      index += extension.consumed;
      continue;
    }
    const exclude = takeOptionValue(argv, index, arg, ["-E", "--exclude"]);
    if (exclude) {
      filters.excludeGlobs.push(exclude.value);
      index += exclude.consumed;
      continue;
    }
    const depth = takeOptionValue(argv, index, arg, ["-d", "--max-depth", "--min-depth"]);
    if (depth) {
      const value = nonNegativeInteger(depth.value);
      if (value === undefined) return unknownResult(input, "unsupported_option");
      if (isOptionNamed(arg, "--min-depth")) filters.minDepth = value;
      else filters.maxDepth = value;
      index += depth.consumed;
      continue;
    }
    const entryType = takeOptionValue(argv, index, arg, ["-t", "--type"]);
    if (entryType) {
      const type = fdEntryType(entryType.value);
      if (!type) return unknownResult(input, "unsupported_option");
      filters.entryTypes.push(type);
      index += entryType.consumed;
      continue;
    }
    const searchPath = takeOptionValue(argv, index, arg, ["--search-path", "--base-directory"]);
    if (searchPath) {
      searchPaths.push(searchPath.value);
      index += searchPath.consumed;
      continue;
    }
    const ignored = takeOptionValue(argv, index, arg, [
      "-j",
      "--threads",
      "--max-results",
      "--format",
      "--path-separator",
      "--owner",
      "--changed-before",
      "--changed-within",
      "--size",
    ]);
    if (ignored) {
      index += ignored.consumed;
      continue;
    }
    if (arg.startsWith("-")) return unknownResult(input, "unsupported_option");
    operands.push(arg);
  }

  const [pattern, ...operandPaths] = operands;
  if (pattern !== undefined) {
    filters.namePatterns.push({
      text: pattern,
      syntax,
      target: "name",
      ...(caseSensitive === undefined ? {} : { caseSensitive }),
    });
  }
  return listResult(
    "fd",
    [...searchPaths, ...operandPaths],
    filters,
    "directory",
  );
}

function adaptDu(
  input: CommandAdapterInput,
  argv: string[],
): CommandAdapterResult {
  const filters = mutableListFilters();
  const paths: string[] = [];
  let afterDoubleDash = false;

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (afterDoubleDash) {
      paths.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (/^-[0-9]+$/.test(arg)) {
      filters.maxDepth = Number.parseInt(arg.slice(1), 10);
      continue;
    }
    if (arg.startsWith("-") && !arg.startsWith("--")) {
      const cluster = arg.slice(1);
      let consumedNext = 0;
      for (let offset = 0; offset < cluster.length; offset += 1) {
        const flag = cluster[offset]!;
        if ("ahbcHkLlmPsSx".includes(flag)) continue;
        if (flag === "d" || flag === "B") {
          const attached = cluster.slice(offset + 1);
          const value = attached || argv[index + 1];
          if (value === undefined) return unknownResult(input, "unsupported_option");
          if (flag === "d") {
            const depth = nonNegativeInteger(value);
            if (depth === undefined) return unknownResult(input, "unsupported_option");
            filters.maxDepth = depth;
          }
          consumedNext = attached ? 0 : 1;
          offset = cluster.length;
          break;
        }
        return unknownResult(input, "unsupported_option");
      }
      index += consumedNext;
      continue;
    }
    if (arg.startsWith("--")) {
      const option = longOptionName(arg);
      if ([
        "--all",
        "--apparent-size",
        "--bytes",
        "--count-links",
        "--dereference",
        "--dereference-args",
        "--human-readable",
        "--inodes",
        "--one-file-system",
        "--separate-dirs",
        "--summarize",
        "--si",
        "--total",
      ].includes(option)) {
        if (arg.includes("=")) return unknownResult(input, "unsupported_option");
        continue;
      }
      const depth = takeOptionValue(argv, index, arg, ["--max-depth"]);
      if (depth) {
        const value = nonNegativeInteger(depth.value);
        if (value === undefined) return unknownResult(input, "unsupported_option");
        filters.maxDepth = value;
        index += depth.consumed;
        continue;
      }
      const exclude = takeOptionValue(argv, index, arg, ["--exclude"]);
      if (exclude) {
        filters.excludeGlobs.push(exclude.value);
        index += exclude.consumed;
        continue;
      }
      const ignored = takeOptionValue(argv, index, arg, [
        "--block-size",
        "--threshold",
        "--time",
        "--time-style",
      ], new Set(["--time"]));
      if (ignored) {
        index += ignored.consumed;
        continue;
      }
      if (isOptionNamed(arg, "--exclude-from") || isOptionNamed(arg, "--files0-from")) {
        return unknownResult(input, "ambiguous_semantics");
      }
      return unknownResult(input, "unsupported_option");
    }
    paths.push(arg);
  }

  return listResult("du", paths, filters, "unknown");
}

function adaptBat(
  input: CommandAdapterInput,
  argv: string[],
  stdin: AbstractShellStream,
): CommandAdapterResult {
  const files: string[] = [];
  let selector: LineSelector | undefined;
  let afterDoubleDash = false;

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (afterDoubleDash) {
      files.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    const lineRange = takeOptionValue(argv, index, arg, ["-r", "--line-range"]);
    if (lineRange) {
      selector = parseBatLineRange(lineRange.value);
      if (!selector) return unknownResult(input, "unsupported_option");
      index += lineRange.consumed;
      continue;
    }
    if (arg.startsWith("--")) {
      const option = longOptionName(arg);
      if (option === "--pager") {
        return unknownResult(input, "ambiguous_semantics");
      }
      if ([
        "--plain",
        "--show-all",
        "--nonprintable-notation",
        "--chop-long-lines",
        "--number",
        "--italic-text",
        "--squeeze-blank",
      ].includes(option)) {
        if (arg.includes("=")) return unknownResult(input, "unsupported_option");
        continue;
      }
      const ignored = takeOptionValue(
        argv,
        index,
        arg,
        [
          "--language",
          "--highlight-line",
          "--tabs",
          "--wrap",
          "--theme",
          "--style",
          "--paging",
          "--color",
          "--decorations",
          "--map-syntax",
          "--terminal-width",
          "--file-name",
        ],
        new Set(["--paging", "--color", "--decorations"]),
      );
      if (ignored) {
        index += ignored.consumed;
        continue;
      }
      return unknownResult(input, "unsupported_option");
    }
    if (arg.startsWith("-") && arg !== "-") {
      if (/^-[AnpP]+$/.test(arg)) continue;
      const ignored = takeOptionValue(argv, index, arg, ["-l", "-H", "-t", "-d"]);
      if (ignored) {
        index += ignored.consumed;
        continue;
      }
      return unknownResult(input, "unsupported_option");
    }
    files.push(arg);
  }

  const source = sourceFromFiles(files, stdin);
  if (!source) return unknownResult(input, "ambiguous_semantics");
  const stdout = selector
    ? selectStream(source, selector, files.length > 0)
    : source;
  if (!stdout) return unknownResult(input, "ambiguous_semantics");
  return result(stdout, [], "complete", "read_only");
}

function adaptLess(
  input: CommandAdapterInput,
  argv: string[],
  stdin: AbstractShellStream,
): CommandAdapterResult {
  if (
    hasNonEmptyShellVariable(input, "LESSOPEN")
    || hasNonEmptyShellVariable(input, "LESSCLOSE")
  ) {
    return unknownResult(input, "ambiguous_semantics");
  }
  const files: string[] = [];
  let afterDoubleDash = false;

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (afterDoubleDash) {
      files.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg.startsWith("+")) return unknownResult(input, "ambiguous_semantics");
    if (arg.startsWith("--")) {
      const option = longOptionName(arg);
      if ([
        "--quit-if-one-screen",
        "--RAW-CONTROL-CHARS",
        "--chop-long-lines",
        "--LINE-NUMBERS",
        "--no-init",
        "--quit-at-eof",
        "--silent",
        "--tilde",
      ].includes(option)) {
        if (arg.includes("=")) return unknownResult(input, "unsupported_option");
        continue;
      }
      if (option === "--pattern" || option === "--tag") {
        return unknownResult(input, "ambiguous_semantics");
      }
      const ignored = takeOptionValue(argv, index, arg, [
        "--prompt",
        "--tabs",
        "--shift",
        "--jump-target",
        "--window",
      ]);
      if (ignored) {
        index += ignored.consumed;
        continue;
      }
      return unknownResult(input, "unsupported_option");
    }
    if (arg.startsWith("-") && arg !== "-") {
      if (/^-[EFKLMNQRSUX~]+$/.test(arg)) continue;
      if (/^-\d+$/.test(arg)) continue;
      if (/^-[pt]/.test(arg)) return unknownResult(input, "ambiguous_semantics");
      const ignored = takeOptionValue(argv, index, arg, ["-P", "-x", "-y", "-z", "-j"]);
      if (ignored) {
        index += ignored.consumed;
        continue;
      }
      return unknownResult(input, "unsupported_option");
    }
    files.push(arg);
  }

  const source = sourceFromFiles(files, stdin);
  return source
    ? result(source, [], "complete", "read_only")
    : unknownResult(input, "ambiguous_semantics");
}

function adaptMore(
  input: CommandAdapterInput,
  argv: string[],
  stdin: AbstractShellStream,
): CommandAdapterResult {
  const files: string[] = [];
  let afterDoubleDash = false;
  for (const arg of argv.slice(1)) {
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("+")) {
      return unknownResult(input, "ambiguous_semantics");
    }
    if (!afterDoubleDash && arg.startsWith("-") && arg !== "-") {
      if (/^-[dlfpcsu]+$/.test(arg) || /^-\d+$/.test(arg)) continue;
      return unknownResult(input, "unsupported_option");
    }
    files.push(arg);
  }
  const source = sourceFromFiles(files, stdin);
  return source
    ? result(source, [], "complete", "read_only")
    : unknownResult(input, "ambiguous_semantics");
}

function adaptNl(
  input: CommandAdapterInput,
  argv: string[],
  stdin: AbstractShellStream,
): CommandAdapterResult {
  const files: string[] = [];
  let afterDoubleDash = false;
  const valueOptions = new Set([
    "-b",
    "-d",
    "-f",
    "-h",
    "-i",
    "-l",
    "-n",
    "-s",
    "-v",
    "-w",
    "--body-numbering",
    "--section-delimiter",
    "--footer-numbering",
    "--header-numbering",
    "--line-increment",
    "--join-blank-lines",
    "--number-format",
    "--number-separator",
    "--starting-line-number",
    "--number-width",
  ]);

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (afterDoubleDash) {
      files.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      const option = [...valueOptions].find((candidate) => isOptionNamed(arg, candidate));
      if (!option) return unknownResult(input, "unsupported_option");
      const taken = takeOptionValue(argv, index, arg, [option]);
      if (!taken) return unknownResult(input, "unsupported_option");
      index += taken.consumed;
      continue;
    }
    files.push(arg);
  }
  if (files.length > 1) return unknownResult(input, "ambiguous_semantics");
  const source = sourceFromFiles(files, stdin);
  return source
    ? result(source, [], "complete", "read_only")
    : unknownResult(input, "ambiguous_semantics");
}

function adaptCut(
  input: CommandAdapterInput,
  argv: string[],
  stdin: AbstractShellStream,
): CommandAdapterResult {
  const files: string[] = [];
  let selectedMode = false;
  let suppressNonDelimited = false;
  let afterDoubleDash = false;

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (afterDoubleDash) {
      files.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg === "-z" || arg === "--zero-terminated") {
      return unknownResult(input, "ambiguous_semantics");
    }
    if ([
      "--complement",
      "--only-delimited",
    ].includes(arg) || /^-[sn]+$/.test(arg)) {
      if (arg === "--only-delimited" || arg.includes("s")) {
        suppressNonDelimited = true;
      }
      continue;
    }
    const selection = takeOptionValue(argv, index, arg, [
      "-b",
      "-c",
      "-f",
      "--bytes",
      "--characters",
      "--fields",
    ]);
    if (selection) {
      selectedMode = true;
      index += selection.consumed;
      continue;
    }
    const ignored = takeOptionValue(argv, index, arg, [
      "-d",
      "--delimiter",
      "--output-delimiter",
    ]);
    if (ignored) {
      if (
        isOptionNamed(arg, "--output-delimiter")
        && /[\r\n]/.test(ignored.value)
      ) {
        return unknownResult(input, "ambiguous_semantics");
      }
      index += ignored.consumed;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      return unknownResult(input, "unsupported_option");
    }
    files.push(arg);
  }

  if (!selectedMode) return unknownResult(input, "ambiguous_semantics");
  const source = sourceFromFiles(files, stdin);
  if (!source) return unknownResult(input, "ambiguous_semantics");
  if (!suppressNonDelimited) {
    return result(source, [], "complete", "read_only");
  }
  if (source.type === "file_lines" || source.type === "derived") {
    return result({
      ...source,
      sources: source.sources.map((item) => ({
        ...item,
        lines: {
          kind: "dynamic",
          expression: "cut suppresses records without delimiters",
        },
      })),
    }, [], "complete", "read_only");
  }
  return result(source, [], "complete", "read_only");
}

function adaptSort(
  input: CommandAdapterInput,
  argv: string[],
  stdin: AbstractShellStream,
): CommandAdapterResult {
  const files: string[] = [];
  let afterDoubleDash = false;
  let preservesPathRecords = true;

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (afterDoubleDash) {
      files.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (
      isOptionNamed(arg, "-o")
      || isOptionNamed(arg, "--output")
      || isOptionNamed(arg, "--compress-program")
    ) {
      return unknownResult(input, "ambiguous_semantics");
    }
    if (isOptionNamed(arg, "--random-source")) {
      return unknownResult(input, "ambiguous_semantics");
    }
    if (arg.startsWith("--")) {
      const option = longOptionName(arg);
      if ([
        "--ignore-leading-blanks",
        "--dictionary-order",
        "--ignore-case",
        "--general-numeric-sort",
        "--human-numeric-sort",
        "--ignore-nonprinting",
        "--month-sort",
        "--numeric-sort",
        "--random-sort",
        "--reverse",
        "--version-sort",
        "--check",
        "--merge",
        "--stable",
        "--unique",
        "--zero-terminated",
      ].includes(option)) {
        if (arg.includes("=")) return unknownResult(input, "unsupported_option");
        if (option === "--check" || option === "--zero-terminated") {
          preservesPathRecords = false;
        }
        continue;
      }
      const ignored = takeOptionValue(argv, index, arg, [
        "--batch-size",
        "--buffer-size",
        "--field-separator",
        "--key",
        "--parallel",
        "--temporary-directory",
      ]);
      if (ignored) {
        index += ignored.consumed;
        continue;
      }
      return unknownResult(input, "unsupported_option");
    }
    if (arg.startsWith("-") && arg !== "-") {
      const cluster = arg.slice(1);
      let consumedNext = 0;
      for (let offset = 0; offset < cluster.length; offset += 1) {
        const flag = cluster[offset]!;
        if ("bdfghinMrsVcuVz".includes(flag)) {
          if (flag === "c" || flag === "z") preservesPathRecords = false;
          continue;
        }
        if ("kSTt".includes(flag)) {
          const attached = cluster.slice(offset + 1);
          const value = attached || argv[index + 1];
          if (value === undefined) return unknownResult(input, "unsupported_option");
          consumedNext = attached ? 0 : 1;
          offset = cluster.length;
          break;
        }
        return unknownResult(input, "unsupported_option");
      }
      index += consumedNext;
      continue;
    }
    files.push(arg);
  }

  const source = sourceFromFiles(files, stdin);
  if (!source) {
    return unknownResult(input, "ambiguous_semantics");
  }
  const stdout = destroyLineMapping(source);
  return result(
    preservesPathRecords ? stdout : invalidatePathRecords(stdout),
    [],
    "complete",
    "read_only",
  );
}

function adaptUniq(
  input: CommandAdapterInput,
  argv: string[],
  stdin: AbstractShellStream,
): CommandAdapterResult {
  const files: string[] = [];
  let afterDoubleDash = false;
  let preservesPathRecords = true;

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (afterDoubleDash) {
      files.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (isOptionNamed(arg, "-o") || isOptionNamed(arg, "--output")) {
      return unknownResult(input, "ambiguous_semantics");
    }
    if (/^-[cdiuDfz]+$/.test(arg) || [
      "--count",
      "--repeated",
      "--all-repeated",
      "--ignore-case",
      "--unique",
      "--zero-terminated",
    ].includes(arg)) {
      if (
        (arg.startsWith("-") && !arg.startsWith("--") && /[cz]/.test(arg))
        || arg === "--count"
        || arg === "--zero-terminated"
      ) {
        preservesPathRecords = false;
      }
      continue;
    }
    const groupsRecords = isOptionNamed(arg, "--group");
    const ignored = takeOptionValue(argv, index, arg, [
      "-f",
      "-s",
      "-w",
      "--skip-fields",
      "--skip-chars",
      "--check-chars",
      "--group",
    ]);
    if (ignored) {
      if (groupsRecords) preservesPathRecords = false;
      index += ignored.consumed;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      return unknownResult(input, "unsupported_option");
    }
    files.push(arg);
  }

  if (files.length > 1) return unknownResult(input, "ambiguous_semantics");
  const source = sourceFromFiles(files, stdin);
  if (!source) return unknownResult(input, "ambiguous_semantics");
  const stdout = destroyLineMapping(source);
  return result(
    preservesPathRecords ? stdout : invalidatePathRecords(stdout),
    [],
    "complete",
    "read_only",
  );
}

function adaptWc(
  input: CommandAdapterInput,
  argv: ShellPath[],
  stdin: AbstractShellStream,
): CommandAdapterResult {
  const files: ShellPath[] = [];
  let afterDoubleDash = false;

  for (const arg of argv.slice(1)) {
    if (typeof arg !== "string") {
      if (!isSimplePathGlob(arg)) {
        return unknownResult(input, "dynamic_word");
      }
      files.push(arg);
      continue;
    }
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && isOptionNamed(arg, "--files0-from")) {
      return unknownResult(input, "ambiguous_semantics");
    }
    if (!afterDoubleDash && arg.startsWith("-") && arg !== "-") {
      if (/^-[clmwL]+$/.test(arg) || [
        "--bytes",
        "--chars",
        "--lines",
        "--max-line-length",
        "--words",
        "--total=auto",
        "--total=always",
        "--total=only",
        "--total=never",
      ].includes(arg)) {
        continue;
      }
      return unknownResult(input, "unsupported_option");
    }
    files.push(arg);
  }

  const source = sourceFromFiles(files, stdin);
  if (!source) return unknownResult(input, "ambiguous_semantics");
  return result(destroyLineMapping(source), [], "complete", "read_only");
}

function adaptTee(
  input: CommandAdapterInput,
  argv: string[],
  stdin: AbstractShellStream,
): CommandAdapterResult {
  const files: string[] = [];
  let afterDoubleDash = false;

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (afterDoubleDash) {
      files.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (/^-[aip]+$/.test(arg) || [
      "--append",
      "--ignore-interrupts",
    ].includes(arg)) {
      continue;
    }
    const ignored = takeOptionValue(
      argv,
      index,
      arg,
      ["--output-error"],
      new Set(["--output-error"]),
    );
    if (ignored) {
      index += ignored.consumed;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      return unknownResult(input, "unsupported_option");
    }
    files.push(arg);
  }

  if (files.length > 0) return unknownResult(input, "ambiguous_semantics");
  if (stdin.type === "empty" || stdin.type === "unknown") {
    return unknownResult(input, "ambiguous_semantics");
  }
  return result(stdin, [], "complete", "read_only");
}

function adaptAwk(
  input: CommandAdapterInput,
  argv: string[],
  stdin: AbstractShellStream,
): CommandAdapterResult {
  const operands: string[] = [];

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--") {
      operands.push(...argv.slice(index + 1));
      break;
    }
    if (arg === "-f" || arg === "--file" || arg.startsWith("--file=")) {
      return unknownResult(input, "ambiguous_semantics");
    }
    if (isOptionNamed(arg, "-v") || isOptionNamed(arg, "--assign")) {
      return unknownResult(input, "ambiguous_semantics");
    }
    const ignored = takeOptionValue(argv, index, arg, [
      "-F",
      "--field-separator",
    ]);
    if (ignored) {
      index += ignored.consumed;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      return unknownResult(input, "unsupported_option");
    }
    operands.push(arg);
  }

  const [script, ...files] = operands;
  if (!script) return unknownResult(input, "ambiguous_semantics");
  if (files.some((file) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(file))) {
    return unknownResult(input, "ambiguous_semantics");
  }
  const selector = parseSafeAwkSelector(script);
  if (selector === undefined) return unknownResult(input, "ambiguous_semantics");
  const source = sourceFromFiles(files, stdin);
  if (!source) return unknownResult(input, "ambiguous_semantics");
  const stdout = selector === null ? source : selectStream(source, selector);
  return stdout
    ? result(stdout, [], "complete", "read_only")
    : unknownResult(input, "ambiguous_semantics");
}

function prepareInput(
  initial: AbstractShellStream,
  redirections: ShellRedirection[],
): PreparedInput {
  let stdin = initial;
  let redirectsStdout = false;
  let completeness: ShellCompleteness = "complete";
  let effects: ShellEffects = "read_only";

  for (const redirection of redirections) {
    const descriptor = effectiveRedirectionDescriptor(redirection);
    const dynamicTarget =
      redirection.target !== undefined &&
      typeof redirection.target !== "string";
    if (dynamicTarget) completeness = combineCompleteness(completeness, "partial");

    switch (redirection.kind) {
      case "input": {
        if (descriptor !== 0) break;
        stdin = redirectionInputStream(redirection);
        break;
      }
      case "heredoc":
        if (descriptor !== 0) break;
        stdin = {
          type: "literal",
          ...(redirection.heredocBody === undefined
            ? {}
            : { value: redirection.heredocBody }),
        };
        break;
      case "here_string":
        if (descriptor !== 0) break;
        stdin = {
          type: "literal",
          ...(redirection.target === undefined ? {} : { value: redirection.target }),
        };
        break;
      case "output":
      case "append":
        if (!redirectionTargetsNullDevice(redirection)) {
          effects = "side_effecting";
        }
        if (redirectionAffectsStdout(redirection, descriptor)) {
          redirectsStdout = true;
        }
        break;
      case "read_write":
        effects = "side_effecting";
        if (descriptor === 0) stdin = redirectionInputStream(redirection);
        break;
      case "file_descriptor": {
        completeness = combineCompleteness(completeness, "partial");
        if (redirection.operator === "<&" && descriptor === 0) {
          stdin = { type: "unknown", reason: "ambiguous_semantics" };
        }
        if (redirection.operator === ">&" && descriptor === 1) {
          redirectsStdout = true;
        }
        break;
      }
      case "process_substitution":
      case "unknown":
        completeness = combineCompleteness(completeness, "partial");
        effects = combineEffects(effects, "unknown");
        break;
    }
  }

  return { stdin, redirectsStdout, completeness, effects };
}

function effectiveRedirectionDescriptor(
  redirection: ShellRedirection,
): number {
  if (redirection.fileDescriptor !== undefined) return redirection.fileDescriptor;
  if (
    redirection.kind === "input" ||
    redirection.kind === "read_write" ||
    redirection.kind === "heredoc" ||
    redirection.kind === "here_string" ||
    redirection.operator === "<&"
  ) {
    return 0;
  }
  return 1;
}

function redirectionAffectsStdout(
  redirection: ShellRedirection,
  descriptor: number,
): boolean {
  return descriptor === 1 ||
    redirection.operator === "&>" ||
    redirection.operator === "&>>";
}

function redirectionTargetsNullDevice(
  redirection: ShellRedirection,
): boolean {
  return redirection.target === "/dev/null";
}

function redirectionInputStream(
  redirection: ShellRedirection,
): AbstractShellStream {
  return typeof redirection.target === "string"
    ? fileStream(redirection.target, "redirection_input")
    : { type: "unknown", reason: "dynamic_word" };
}

function selectStream(
  stream: AbstractShellStream,
  selector: LineSelector,
  perSource = false,
): AbstractShellStream | undefined {
  switch (stream.type) {
    case "file_lines":
      return {
        type: "file_lines",
        sources: selectFileSources(stream.sources, selector, perSource),
      };
    case "derived":
      return {
        ...stream,
        sources: selectFileSources(stream.sources, selector, perSource),
      };
    case "search_results":
      if (selector.kind === "dynamic" || selector.kind === "ranges") {
        return undefined;
      }
      return {
        ...stream,
        resultRecords: composeResultSelection(stream.resultRecords, selector),
      };
    case "file_paths":
      if (selector.kind === "dynamic" || selector.kind === "ranges") {
        return undefined;
      }
      return {
        ...stream,
        resultRecords: composeResultSelection(stream.resultRecords, selector),
      };
    case "environment":
      return stream;
    case "literal":
    case "empty":
      return stream;
    case "unknown":
      return undefined;
  }
}

function selectFileSources(
  sources: FileLineSource[],
  selector: LineSelector,
  perSource: boolean,
): FileLineSource[] {
  if (perSource || sources.length <= 1) {
    return sources.map((source) => ({
      ...source,
      lines: selectSourceLines(source.lines, selector),
    }));
  }
  return sources.map((source) => ({
    ...source,
    lines: {
      kind: "dynamic",
      expression: "line selection over concatenated files",
    },
  }));
}

function selectSourceLines(
  current: StreamLineSelection,
  selector: LineSelector,
): StreamLineSelection {
  if (selector.kind === "dynamic") {
    return { kind: "dynamic", expression: selector.expression };
  }
  if (selector.kind === "ranges") {
    if (current.kind === "all") {
      return { kind: "ranges", ranges: normalizeLineRanges(selector.ranges) };
    }
    if (current.kind === "ranges") {
      return {
        kind: "ranges",
        ranges: normalizeLineRanges(
          selector.ranges.flatMap(([start, end]) =>
            sliceLineRanges(current.ranges, start, end)
          ),
        ),
      };
    }
    return {
      kind: "dynamic",
      expression: "disjoint line selection over symbolic input",
    };
  }
  if (selector.kind === "last") return { kind: "last", count: selector.count };
  const start = selector.kind === "first" ? 1 : selector.start;
  const end = selector.kind === "first" ? selector.count : selector.end;

  if (current.kind === "all") {
    return { kind: "ranges", ranges: start > 0 && (end === null || end >= start) ? [[start, end]] : [] };
  }
  if (current.kind === "ranges") {
    return { kind: "ranges", ranges: sliceLineRanges(current.ranges, start, end) };
  }
  return { kind: "dynamic", expression: "line selection over symbolic input" };
}

function sliceLineRanges(
  ranges: LineRange[],
  start: number,
  end: number | null,
): LineRange[] {
  if (start < 1 || (end !== null && end < start)) return [];
  const selected: LineRange[] = [];
  let ordinal = 1;

  for (const [rangeStart, rangeEnd] of ranges) {
    const length = rangeEnd === null ? null : Math.max(0, rangeEnd - rangeStart + 1);
    const ordinalEnd = length === null ? null : ordinal + length - 1;
    const overlapStart = Math.max(start, ordinal);
    const overlapEnd = minimumNullable(end, ordinalEnd);
    if (overlapEnd === null || overlapStart <= overlapEnd) {
      selected.push([
        rangeStart + overlapStart - ordinal,
        overlapEnd === null ? null : rangeStart + overlapEnd - ordinal,
      ]);
    }
    if (length === null || (end !== null && ordinalEnd !== null && ordinalEnd >= end)) break;
    ordinal += length;
  }
  return selected;
}

function composeResultSelection(
  current: ResultRecordSelection | undefined,
  selector: Exclude<
    LineSelector,
    { kind: "dynamic" } | { kind: "ranges" }
  >,
): ResultRecordSelection {
  const next: ResultRecordSelection = selector.kind === "first"
    ? { kind: "first", count: selector.count }
    : selector.kind === "last"
      ? { kind: "last", count: selector.count }
      : { kind: "range", start: selector.start, end: selector.end };
  if (!current) return next;
  if (current.kind === "first" && next.kind === "first") {
    return { kind: "first", count: Math.min(current.count, next.count) };
  }
  return next;
}

function parseHeadTailCount(value: string, tail: boolean): LineSelector | undefined {
  if (tail && /^\+\d+$/.test(value)) {
    const start = Number.parseInt(value.slice(1), 10);
    return start >= 1 ? { kind: "range", start, end: null } : undefined;
  }
  const normalized = tail
    ? value.replace(/^-/, "")
    : value.replace(/^\+/, "");
  if (!/^\d+$/.test(normalized)) return undefined;
  const count = Number.parseInt(normalized, 10);
  if (!Number.isSafeInteger(count)) return undefined;
  return tail ? { kind: "last", count } : { kind: "first", count };
}

function parseSedPrintSelector(script: string): LineSelector | undefined {
  const source = script.trim();
  const clauses = source.split(";").map((clause) => clause.trim());
  const numericRanges = clauses.map(parseNumericSedPrintRange);
  if (
    clauses.length > 0 &&
    clauses.every((clause) => clause.length > 0) &&
    numericRanges.every((range) => range !== undefined)
  ) {
    const ranges = numericRanges as LineRange[];
    return ranges.length === 1
      ? { kind: "range", start: ranges[0]![0], end: ranges[0]![1] }
      : { kind: "ranges", ranges: normalizeLineRanges(ranges) };
  }
  if (clauses.length === 1 && /^\/(?:[^/\\]|\\.)+\/(?:,\+\d+)?p$/.test(source)) {
    return { kind: "dynamic", expression: source };
  }
  return undefined;
}

function parseNumericSedPrintRange(source: string): LineRange | undefined {
  const match = /^(\d+)(?:,(\d+|\$))?p$/.exec(source);
  if (!match) return undefined;
  const start = Number.parseInt(match[1]!, 10);
  const end = match[2] === undefined
    ? start
    : match[2] === "$"
      ? null
      : Number.parseInt(match[2], 10);
  if (start < 1 || (end !== null && end < start)) return undefined;
  return [start, end];
}

function isSafeSedSubstitution(script: string): boolean {
  if (script.length < 4 || script[0] !== "s") return false;
  const delimiter = script[1]!;
  if (/^[A-Za-z0-9\\\s]$/.test(delimiter)) return false;
  const patternEnd = nextUnescapedDelimiter(script, delimiter, 2);
  if (patternEnd === -1) return false;
  const replacementEnd = nextUnescapedDelimiter(
    script,
    delimiter,
    patternEnd + 1,
  );
  if (replacementEnd === -1) return false;
  const body = script.slice(0, replacementEnd + 1);
  const replacement = script.slice(patternEnd + 1, replacementEnd);
  if (
    body.includes("\n")
    || body.includes("\r")
    || /\\n/.test(replacement)
  ) {
    return false;
  }
  return /^[0-9giIpMm]*$/.test(script.slice(replacementEnd + 1).trim());
}

function nextUnescapedDelimiter(
  source: string,
  delimiter: string,
  start: number,
): number {
  for (let index = start; index < source.length; index += 1) {
    if (source[index] === "\\") {
      index += 1;
      continue;
    }
    if (source[index] === delimiter) return index;
  }
  return -1;
}

function argumentPattern(
  text: string,
  syntax: ArgumentSearchPattern["syntax"],
  dialect: ArgumentSearchPattern["dialect"],
): ArgumentSearchPattern {
  return {
    text,
    syntax,
    source: "argument",
    ...(dialect ? { dialect } : {}),
  };
}

function filePattern(
  path: string,
  syntax: FileSearchPattern["syntax"],
  dialect: FileSearchPattern["dialect"],
): FileSearchPattern {
  return {
    path,
    syntax,
    source: "file",
    ...(dialect ? { dialect } : {}),
  };
}

function searchPatterns(
  options: ParsedSearchOptions,
): SearchPattern[] {
  return options.patterns.map((pattern) =>
    pattern.source === "argument"
      ? argumentPattern(pattern.value, options.syntax, options.dialect)
      : filePattern(pattern.value, options.syntax, options.dialect)
  );
}

function patternFilePaths(
  options: ParsedSearchOptions,
): string[] {
  return options.patterns.flatMap((pattern) =>
    pattern.source === "file" ? [pattern.value] : []
  );
}

function patternFileReadEvents(
  paths: string[],
  execution: ShellExecution,
): ReadEvent[] {
  return paths.map((path) => ({
    kind: "read",
    path,
    observedRanges: null,
    coverage: "all",
    outputMapping: "preserved",
    role: "search_patterns",
    execution,
    certainty: "exact",
  }));
}

function scopesFromInput(
  stream: AbstractShellStream,
): SearchScope[] | undefined {
  if (stream.type === "file_lines" || stream.type === "derived") {
    return stream.sources.map((source) => ({
      path: source.path,
      pathKind: "file",
      observedRanges: observedLineRangesFromSelection(source.lines),
    }));
  }
  if (stream.type === "literal") return [];
  if (stream.type === "environment") return [];
  if (stream.type === "unknown") {
    return [{
      path: {
        kind: "dynamic",
        expression: "stdin",
        reason: "unsupported_expansion",
      },
      pathKind: "unknown",
      observedRanges: null,
    }];
  }
  return undefined;
}

function searchScopes(
  operands: string[],
  stdin: AbstractShellStream,
  pathKind: SearchScope["pathKind"],
  fallback: SearchScope[],
): SearchScope[] {
  if (operands.length === 0) return scopesFromInput(stdin) ?? fallback;
  return operands.flatMap((operand) => {
    if (operand !== "-") return [literalScope(operand, pathKind)];
    return scopesFromInput(stdin) ?? [literalScope("-", "unknown")];
  });
}

function literalScope(
  path: string,
  pathKind: SearchScope["pathKind"],
): SearchScope {
  return { path, pathKind, observedRanges: null };
}

function listResult(
  tool: string,
  paths: ShellPath[],
  filters: MutableListFilters,
  explicitPathKind: SearchScope["pathKind"],
  pathRecords?: boolean,
): CommandAdapterResult {
  const scope = paths.length > 0
    ? paths.map((path) => ({
      path,
      pathKind: explicitPathKind,
      observedRanges: null,
    }))
    : [literalScope(".", "directory")];
  const compact = compactListFilters(filters);
  return result({
    type: "file_paths",
    tool,
    scope,
    ...(compact ? { filters: compact } : {}),
    ...(pathRecords === undefined ? {} : { pathRecords }),
  }, [], "complete", "read_only");
}

function mutableListFilters(): MutableListFilters {
  return {
    includeGlobs: [],
    excludeGlobs: [],
    excludePathPatterns: [],
    prunedPathPatterns: [],
    namePatterns: [],
    extensions: [],
    fileTypes: [],
    excludeFileTypes: [],
    entryTypes: [],
  };
}

function compactListFilters(
  filters: MutableListFilters,
): ListFilters | undefined {
  const compact: ListFilters = {
    ...(filters.includeGlobs.length > 0
      ? { includeGlobs: filters.includeGlobs }
      : {}),
    ...(filters.excludeGlobs.length > 0
      ? { excludeGlobs: filters.excludeGlobs }
      : {}),
    ...(filters.excludePathPatterns.length > 0
      ? { excludePathPatterns: filters.excludePathPatterns }
      : {}),
    ...(filters.prunedPathPatterns.length > 0
      ? { prunedPathPatterns: filters.prunedPathPatterns }
      : {}),
    ...(filters.namePatterns.length > 0
      ? { namePatterns: filters.namePatterns }
      : {}),
    ...(filters.namePatternMode ? { namePatternMode: filters.namePatternMode } : {}),
    ...(filters.extensions.length > 0
      ? { extensions: filters.extensions }
      : {}),
    ...(filters.fileTypes.length > 0
      ? { fileTypes: filters.fileTypes }
      : {}),
    ...(filters.excludeFileTypes.length > 0
      ? { excludeFileTypes: filters.excludeFileTypes }
      : {}),
    ...(filters.entryTypes.length > 0
      ? { entryTypes: filters.entryTypes }
      : {}),
    ...(filters.minDepth === undefined ? {} : { minDepth: filters.minDepth }),
    ...(filters.maxDepth === undefined ? {} : { maxDepth: filters.maxDepth }),
    ...(filters.hidden === undefined ? {} : { hidden: filters.hidden }),
    ...(filters.oneFileSystem === undefined
      ? {}
      : { oneFileSystem: filters.oneFileSystem }),
  };
  return Object.keys(compact).length > 0 ? compact : undefined;
}

function addListGlob(
  filters: MutableListFilters,
  value: string,
): void {
  if (value.startsWith("!")) filters.excludeGlobs.push(value.slice(1));
  else filters.includeGlobs.push(value);
}

function sourceFromFiles(
  files: ShellPath[],
  stdin: AbstractShellStream,
): AbstractShellStream | undefined {
  if (files.length === 0) {
    return stdin.type === "empty" || stdin.type === "unknown"
      ? undefined
      : stdin;
  }
  return concatenateFileStreams(
    files.map((file) =>
      typeof file === "string" && file === "-" ? stdin : fileStream(file)
    ),
  );
}

function destroyLineMapping(
  stream: AbstractShellStream,
): AbstractShellStream {
  if (stream.type === "file_lines" || stream.type === "derived") {
    const sources = stream.sources.map((source) => ({
      ...source,
      outputMapping: "destroyed" as const,
    }));
    const derived: DerivedStream = {
      type: "derived",
      sources,
      outputMapping: "destroyed",
    };
    return derived;
  }
  return stream;
}

function invalidatePathRecords(
  stream: AbstractShellStream,
): AbstractShellStream {
  return stream.type === "file_paths" && stream.pathRecords === true
    ? { ...stream, pathRecords: false }
    : stream;
}

type TakenOptionValue = {
  value: string;
  consumed: number;
};

function takeOptionValue(
  argv: ShellPath[],
  index: number,
  arg: string,
  names: string[],
  optionalValues: ReadonlySet<string> = new Set(),
): TakenOptionValue | undefined {
  for (const name of names) {
    if (name.startsWith("--")) {
      if (arg === name) {
        if (optionalValues.has(name)) return { value: "", consumed: 0 };
        const value = argv[index + 1];
        return typeof value === "string" ? { value, consumed: 1 } : undefined;
      }
      if (arg.startsWith(`${name}=`)) {
        return { value: arg.slice(name.length + 1), consumed: 0 };
      }
      continue;
    }

    if (arg === name) {
      if (optionalValues.has(name)) return { value: "", consumed: 0 };
      const value = argv[index + 1];
      return typeof value === "string" ? { value, consumed: 1 } : undefined;
    }
    if (arg.startsWith(name) && arg.length > name.length) {
      return { value: arg.slice(name.length), consumed: 0 };
    }
  }
  return undefined;
}

function isOptionNamed(arg: string, name: string): boolean {
  if (name.startsWith("--")) return arg === name || arg.startsWith(`${name}=`);
  return arg === name || (arg.startsWith(name) && arg.length > name.length);
}

function longOptionName(arg: string): string {
  const equals = arg.indexOf("=");
  return equals === -1 ? arg : arg.slice(0, equals);
}

function directoryListBooleanLongOption(
  option: string,
  tool: "ls" | "eza" | "exa",
): boolean {
  const common = new Set([
    "--all",
    "--almost-all",
    "--classify",
    "--dereference",
    "--directory",
    "--group-directories-first",
    "--human-readable",
    "--inode",
    "--long",
    "--numeric-uid-gid",
    "--one-file-system",
    "--recursive",
    "--reverse",
  ]);
  if (common.has(option)) return true;
  if (tool === "ls") {
    return new Set([
      "--author",
      "--escape",
      "--dereference-command-line",
      "--dereference-command-line-symlink-to-dir",
      "--file-type",
      "--full-time",
      "--hide-control-chars",
      "--no-group",
      "--show-control-chars",
      "--size",
      "--zero",
    ]).has(option);
  }
  return new Set([
    "--across",
    "--binary",
    "--git",
    "--git-ignore",
    "--grid",
    "--header",
    "--links",
    "--mounts",
    "--no-permissions",
    "--no-filesize",
    "--no-user",
    "--octal-permissions",
    "--oneline",
    "--tree",
  ]).has(option);
}

function directoryListValueLongOptions(
  tool: "ls" | "eza" | "exa",
): string[] {
  return tool === "ls"
    ? [
      "--block-size",
      "--color",
      "--format",
      "--indicator-style",
      "--quoting-style",
      "--sort",
      "--tabsize",
      "--time",
      "--time-style",
      "--width",
    ]
    : [
      "--color",
      "--color-scale",
      "--icons",
      "--hyperlink",
      "--sort",
      "--time-style",
      "--group-directories-first",
    ];
}

function directoryListBooleanShortOption(
  flag: string,
  tool: "ls" | "eza" | "exa",
): boolean {
  return (tool === "ls"
    ? "AbBcCdDfFghHiklLmnpqQrRsStuUvxXZ1"
    : "1AbBcdfFghHilMnoRrSsTUXZ"
  ).includes(flag);
}

function findEntryType(value: string | undefined): ListEntryType | undefined {
  switch (value) {
    case "f":
      return "file";
    case "d":
      return "directory";
    case "l":
      return "symlink";
    case "s":
      return "socket";
    case "p":
      return "pipe";
    default:
      return undefined;
  }
}

function fdEntryType(value: string): ListEntryType | undefined {
  switch (value) {
    case "f":
    case "file":
      return "file";
    case "d":
    case "directory":
      return "directory";
    case "l":
    case "symlink":
      return "symlink";
    case "x":
    case "executable":
      return "executable";
    case "e":
    case "empty":
      return "empty";
    case "s":
    case "socket":
      return "socket";
    case "p":
    case "pipe":
      return "pipe";
    default:
      return undefined;
  }
}

function parseBatLineRange(value: string): LineSelector | undefined {
  if (/^\d+$/.test(value)) {
    const line = positiveInteger(value);
    return line === undefined
      ? undefined
      : { kind: "range", start: line, end: line };
  }
  const match = /^(\d*):(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return undefined;
  const start = match[1] ? positiveInteger(match[1]) : 1;
  const end = match[2] ? positiveInteger(match[2]) : null;
  if (start === undefined || (end !== null && (end === undefined || end < start))) {
    return undefined;
  }
  return { kind: "range", start, end };
}

function parseSafeAwkSelector(
  script: string,
): LineSelector | null | undefined {
  const source = script.trim().replace(/\s+/g, " ");
  const print = String.raw`\{\s*print(?:\s+(?:\$\d+|\$0|NF|NR)(?:\s*,\s*(?:\$\d+|\$0|NF|NR))*)?\s*\}`;
  if (source === "1" || new RegExp(`^${print}$`).test(source)) return null;

  const withoutPrint = source.replace(new RegExp(String.raw`\s*${print}$`), "");
  if (/^\/(?:[^/\\]|\\.)+\/$/.test(withoutPrint)) {
    return { kind: "dynamic", expression: withoutPrint };
  }

  let match = /^NR\s*==\s*(\d+)$/.exec(withoutPrint);
  if (match) {
    const line = positiveInteger(match[1]!);
    return line === undefined ? undefined : { kind: "range", start: line, end: line };
  }

  match = /^NR\s*(>=|>)\s*(\d+)\s*&&\s*NR\s*(<=|<)\s*(\d+)$/.exec(withoutPrint);
  if (match) {
    const lower = nonNegativeInteger(match[2]);
    const upper = nonNegativeInteger(match[4]);
    if (lower === undefined || upper === undefined) return undefined;
    const start = lower + (match[1] === ">" ? 1 : 0);
    const end = upper - (match[3] === "<" ? 1 : 0);
    return start >= 1 && end >= start
      ? { kind: "range", start, end }
      : undefined;
  }

  match = /^NR\s*(<=|<|>=|>)\s*(\d+)$/.exec(withoutPrint);
  if (!match) return undefined;
  const line = nonNegativeInteger(match[2]);
  if (line === undefined) return undefined;
  if (match[1] === "<=" || match[1] === "<") {
    const end = line - (match[1] === "<" ? 1 : 0);
    return end >= 1 ? { kind: "range", start: 1, end } : undefined;
  }
  const start = line + (match[1] === ">" ? 1 : 0);
  return start >= 1 ? { kind: "range", start, end: null } : undefined;
}

function nonNegativeInteger(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function positiveInteger(value: string): number | undefined {
  const parsed = nonNegativeInteger(value);
  return parsed !== undefined && parsed >= 1 ? parsed : undefined;
}

function hasNonEmptyShellVariable(
  input: CommandAdapterInput,
  name: string,
): boolean {
  const value = input.state.variables[name];
  return value !== undefined && value !== "";
}

function fileStream(
  path: ShellPath,
  role?: FileLineSource["role"],
): FileLinesStream {
  return {
    type: "file_lines",
    sources: [{
      path,
      pathKind: "file",
      lines: { kind: "all" },
      outputMapping: "preserved",
      ...(role ? { role } : {}),
    }],
  };
}

function concatenateFileStreams(
  streams: AbstractShellStream[],
): FileLinesStream | DerivedStream | undefined {
  if (streams.length === 0) return { type: "file_lines", sources: [] };
  const sources: FileLineSource[] = [];
  let derived = false;
  for (const stream of streams) {
    if (stream.type !== "file_lines" && stream.type !== "derived") return undefined;
    if (stream.type === "derived") derived = true;
    sources.push(...stream.sources);
  }
  return derived
    ? { type: "derived", sources, outputMapping: "destroyed" }
    : { type: "file_lines", sources };
}

function literalArgv(
  input: CommandAdapterInput,
): { ok: true; argv: string[] } | { ok: false; reason: UnknownReason } {
  const argv: string[] = [];
  for (const value of input.argv) {
    if (typeof value !== "string") return { ok: false, reason: "dynamic_word" };
    argv.push(value);
  }
  return { ok: true, argv };
}

function unknownResult(
  input: CommandAdapterInput,
  reason: UnknownReason,
): CommandAdapterResult {
  return {
    stdout: { type: "unknown", reason },
    events: [{
      kind: "unknown",
      command: input.command,
      reason,
      execution: input.execution,
      certainty: "unknown",
    }],
    completeness: "unknown",
    effects: "unknown",
  };
}

function result(
  stdout: AbstractShellStream,
  events: ShellEvent[],
  completeness: ShellCompleteness,
  effects: ShellEffects,
): CommandAdapterResult {
  return { stdout, events, completeness, effects };
}

function combineCompleteness(
  left: ShellCompleteness,
  right: ShellCompleteness,
): ShellCompleteness {
  if (left === "unknown" || right === "unknown") return "unknown";
  if (left === "partial" || right === "partial") return "partial";
  return "complete";
}

function combineEffects(left: ShellEffects, right: ShellEffects): ShellEffects {
  if (left === "side_effecting" || right === "side_effecting") return "side_effecting";
  if (left === "unknown" || right === "unknown") return "unknown";
  return "read_only";
}

function minimumNullable(
  left: number | null,
  right: number | null,
): number | null {
  if (left === null) return right;
  if (right === null) return left;
  return Math.min(left, right);
}
