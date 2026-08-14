import type {
  SearchContext,
  SearchFilters,
  SearchPatternSyntax,
  SearchRegexDialect,
  UnknownReason,
} from "./types.ts";

export type SearchPatternSource =
  | { source: "argument"; value: string }
  | { source: "file"; value: string };

export interface ParsedSearchOptions {
  patterns: SearchPatternSource[];
  operands: string[];
  syntax: SearchPatternSyntax;
  dialect?: SearchRegexDialect;
  filters?: SearchFilters;
  context?: SearchContext;
  maxResultsPerFile?: number;
  recursive: boolean;
}

export type SearchOptionParseResult =
  | { ok: true; value: ParsedSearchOptions }
  | {
    ok: false;
    reason: Extract<
      UnknownReason,
      "unsupported_option" | "ambiguous_semantics"
    >;
  };

type MutableSearchOptions = {
  patterns: SearchPatternSource[];
  operands: string[];
  includeGlobs: string[];
  excludeGlobs: string[];
  fileTypes: string[];
  excludeFileTypes: string[];
  before: number;
  after: number;
  hasContext: boolean;
  maxResultsPerFile?: number;
  maxDepth?: number;
  hidden?: boolean;
  binary?: SearchFilters["binary"];
  recursive: boolean;
};

type LongOption = {
  name: string;
  value?: string;
  attached: boolean;
};

type RequiredValue = {
  value: string;
  consumed: number;
};

const RIPGREP_BOOLEAN_LONG_OPTIONS = new Set([
  "--block-buffered",
  "--byte-offset",
  "--case-sensitive",
  "--column",
  "--count",
  "--count-matches",
  "--crlf",
  "--files-with-matches",
  "--files-without-match",
  "--follow",
  "--glob-case-insensitive",
  "--heading",
  "--ignore-case",
  "--include-zero",
  "--invert-match",
  "--line-buffered",
  "--line-number",
  "--multiline",
  "--multiline-dotall",
  "--no-block-buffered",
  "--no-crlf",
  "--no-filename",
  "--no-glob-case-insensitive",
  "--no-heading",
  "--no-ignore",
  "--no-ignore-dot",
  "--no-ignore-exclude",
  "--no-ignore-global",
  "--no-ignore-parent",
  "--no-ignore-vcs",
  "--no-include-zero",
  "--no-invert-match",
  "--no-line-buffered",
  "--no-line-number",
  "--no-messages",
  "--no-multiline",
  "--no-multiline-dotall",
  "--no-require-git",
  "--no-trim",
  "--no-unicode",
  "--null",
  "--null-data",
  "--one-file-system",
  "--only-matching",
  "--quiet",
  "--smart-case",
  "--sort-files",
  "--trim",
  "--unicode",
  "--vimgrep",
  "--with-filename",
  "--word-regexp",
  "--line-regexp",
]);

const RIPGREP_VALUE_LONG_OPTIONS = new Set([
  "--color",
  "--colors",
  "--context-separator",
  "--dfa-size-limit",
  "--encoding",
  "--field-context-separator",
  "--field-match-separator",
  "--max-columns",
  "--max-filesize",
  "--path-separator",
  "--regex-size-limit",
  "--sort",
  "--sortr",
  "--threads",
]);

const RIPGREP_BOOLEAN_SHORT_OPTIONS = new Set(
  "nNHIsiSwxUvLbclopq0",
);

const GREP_BOOLEAN_LONG_OPTIONS = new Set([
  "--byte-offset",
  "--count",
  "--files-with-matches",
  "--files-without-match",
  "--ignore-case",
  "--initial-tab",
  "--invert-match",
  "--line-buffered",
  "--line-number",
  "--no-filename",
  "--no-group-separator",
  "--no-ignore-case",
  "--no-messages",
  "--null",
  "--null-data",
  "--only-matching",
  "--quiet",
  "--silent",
  "--text",
  "--with-filename",
  "--word-regexp",
  "--line-regexp",
]);

const GREP_BOOLEAN_SHORT_OPTIONS = new Set(
  "inHhwxzsvboqLlcTZU",
);

/**
 * Parse the supported ripgrep option grammar. Unknown flags are rejected
 * instead of being mistaken for patterns or paths.
 */
export function parseRipgrepOptions(
  argv: string[],
): SearchOptionParseResult {
  const parsed = mutableSearchOptions();
  let fixed = false;
  let dialect: SearchRegexDialect | undefined;
  let unrestricted = 0;
  let afterDoubleDash = false;

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (afterDoubleDash) {
      parsed.operands.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg === "-") {
      parsed.operands.push(arg);
      continue;
    }

    if (/^-\d+$/.test(arg)) {
      const count = nonNegativeInteger(arg.slice(1));
      if (count === undefined) return unsupportedOption();
      setBothContext(parsed, count);
      continue;
    }

    if (arg.startsWith("--")) {
      const option = splitLongOption(arg);
      const take = () => takeRequiredValue(argv, index, option);

      switch (option.name) {
        case "--fixed-strings":
          if (option.attached) return unsupportedOption();
          fixed = true;
          continue;
        case "--no-fixed-strings":
          if (option.attached) return unsupportedOption();
          fixed = false;
          continue;
        case "--pcre2":
          if (option.attached) return unsupportedOption();
          dialect = "pcre2";
          continue;
        case "--no-pcre2":
          if (option.attached) return unsupportedOption();
          dialect = undefined;
          continue;
        case "--engine": {
          const required = take();
          if (!required) return unsupportedOption();
          if (!["default", "pcre2", "auto"].includes(required.value)) {
            return unsupportedOption();
          }
          dialect = required.value === "pcre2"
            ? "pcre2"
            : required.value === "default"
              ? "rust"
              : undefined;
          index += required.consumed;
          continue;
        }
        case "--regexp": {
          const required = take();
          if (!required) return unsupportedOption();
          parsed.patterns.push({ source: "argument", value: required.value });
          index += required.consumed;
          continue;
        }
        case "--file": {
          const required = take();
          if (!required || required.value === "-") return ambiguousSemantics();
          parsed.patterns.push({ source: "file", value: required.value });
          index += required.consumed;
          continue;
        }
        case "--glob":
        case "--iglob": {
          const required = take();
          if (!required) return unsupportedOption();
          addGlob(required.value, parsed);
          index += required.consumed;
          continue;
        }
        case "--type": {
          const required = take();
          if (!required || required.value.length === 0) return unsupportedOption();
          parsed.fileTypes.push(required.value);
          index += required.consumed;
          continue;
        }
        case "--type-not": {
          const required = take();
          if (!required || required.value.length === 0) return unsupportedOption();
          parsed.excludeFileTypes.push(required.value);
          index += required.consumed;
          continue;
        }
        case "--after-context":
        case "--before-context":
        case "--context": {
          const required = take();
          const count = required && nonNegativeInteger(required.value);
          if (count === undefined) return unsupportedOption();
          setContext(parsed, option.name, count);
          index += required.consumed;
          continue;
        }
        case "--max-count": {
          const required = take();
          const count = required && nonNegativeInteger(required.value);
          if (count === undefined) return unsupportedOption();
          parsed.maxResultsPerFile = count;
          index += required.consumed;
          continue;
        }
        case "--max-depth":
        case "--maxdepth": {
          const required = take();
          const depth = required && nonNegativeInteger(required.value);
          if (depth === undefined) return unsupportedOption();
          parsed.maxDepth = depth;
          index += required.consumed;
          continue;
        }
        case "--hidden":
          if (option.attached) return unsupportedOption();
          parsed.hidden = true;
          continue;
        case "--no-hidden":
          if (option.attached) return unsupportedOption();
          parsed.hidden = false;
          continue;
        case "--binary":
        case "--text":
          if (option.attached) return unsupportedOption();
          parsed.binary = "include";
          continue;
        case "--no-binary":
        case "--no-text":
          if (option.attached) return unsupportedOption();
          parsed.binary = "default";
          continue;
        case "--unrestricted":
          if (option.attached) return unsupportedOption();
          unrestricted += 1;
          applyUnrestricted(parsed, unrestricted);
          continue;
      }

      if (RIPGREP_BOOLEAN_LONG_OPTIONS.has(option.name)) {
        if (option.attached) return unsupportedOption();
        continue;
      }
      if (RIPGREP_VALUE_LONG_OPTIONS.has(option.name)) {
        const required = take();
        if (!required) return unsupportedOption();
        index += required.consumed;
        continue;
      }
      return unsupportedOption();
    }

    if (arg.startsWith("-")) {
      const cluster = arg.slice(1);
      let consumedNext = 0;
      for (let offset = 0; offset < cluster.length; offset += 1) {
        const flag = cluster[offset]!;
        if (flag === "F") {
          fixed = true;
          continue;
        }
        if (flag === "P") {
          dialect = "pcre2";
          continue;
        }
        if (flag === ".") {
          parsed.hidden = true;
          continue;
        }
        if (flag === "a") {
          parsed.binary = "include";
          continue;
        }
        if (flag === "u") {
          unrestricted += 1;
          applyUnrestricted(parsed, unrestricted);
          continue;
        }
        if (RIPGREP_BOOLEAN_SHORT_OPTIONS.has(flag)) {
          continue;
        }

        if ("efgtTABCmd".includes(flag)) {
          const attached = cluster.slice(offset + 1);
          const value = attached || argv[index + 1];
          if (value === undefined) return unsupportedOption();
          consumedNext = attached ? 0 : 1;

          if (flag === "e") {
            parsed.patterns.push({ source: "argument", value });
          } else if (flag === "f") {
            if (value === "-") return ambiguousSemantics();
            parsed.patterns.push({ source: "file", value });
          } else if (flag === "g") {
            addGlob(value, parsed);
          } else if (flag === "t") {
            if (value.length === 0) return unsupportedOption();
            parsed.fileTypes.push(value);
          } else if (flag === "T") {
            if (value.length === 0) return unsupportedOption();
            parsed.excludeFileTypes.push(value);
          } else if (flag === "A" || flag === "B" || flag === "C") {
            const count = nonNegativeInteger(value);
            if (count === undefined) return unsupportedOption();
            setShortContext(parsed, flag, count);
          } else if (flag === "m") {
            const count = nonNegativeInteger(value);
            if (count === undefined) return unsupportedOption();
            parsed.maxResultsPerFile = count;
          } else if (flag === "d") {
            const depth = nonNegativeInteger(value);
            if (depth === undefined) return unsupportedOption();
            parsed.maxDepth = depth;
          }

          offset = cluster.length;
          break;
        }

        return unsupportedOption();
      }
      index += consumedNext;
      continue;
    }

    parsed.operands.push(arg);
  }

  if (parsed.patterns.length === 0) {
    const pattern = parsed.operands.shift();
    if (pattern === undefined) return ambiguousSemantics();
    parsed.patterns.push({ source: "argument", value: pattern });
  }

  return success(parsed, fixed ? "fixed" : "regex", fixed ? undefined : dialect);
}

/**
 * Parse GNU grep's supported option grammar, including clustered short flags.
 * grep matcher selections are mutually exclusive, unlike ripgrep's independent
 * fixed-string and regex-engine switches.
 */
export function parseGrepOptions(
  argv: string[],
  tool: "grep" | "egrep" | "fgrep",
): SearchOptionParseResult {
  const parsed = mutableSearchOptions();
  let matcher: "basic" | "extended" | "fixed" | "pcre2" =
    tool === "egrep" ? "extended" : tool === "fgrep" ? "fixed" : "basic";
  let matcherWasSelected = tool !== "grep";
  let matcherConflict = false;
  let afterDoubleDash = false;

  const selectMatcher = (next: typeof matcher) => {
    if (matcherWasSelected && matcher !== next) matcherConflict = true;
    matcher = next;
    matcherWasSelected = true;
  };

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (afterDoubleDash) {
      parsed.operands.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg === "-") {
      parsed.operands.push(arg);
      continue;
    }

    if (/^-\d+$/.test(arg)) {
      const count = nonNegativeInteger(arg.slice(1));
      if (count === undefined) return unsupportedOption();
      setBothContext(parsed, count);
      continue;
    }

    if (arg.startsWith("--")) {
      const option = splitLongOption(arg);
      const take = () => takeRequiredValue(argv, index, option);

      switch (option.name) {
        case "--basic-regexp":
          if (option.attached) return unsupportedOption();
          selectMatcher("basic");
          continue;
        case "--extended-regexp":
          if (option.attached) return unsupportedOption();
          selectMatcher("extended");
          continue;
        case "--fixed-strings":
          if (option.attached) return unsupportedOption();
          selectMatcher("fixed");
          continue;
        case "--perl-regexp":
          if (option.attached) return unsupportedOption();
          selectMatcher("pcre2");
          continue;
        case "--regexp": {
          const required = take();
          if (!required) return unsupportedOption();
          parsed.patterns.push({ source: "argument", value: required.value });
          index += required.consumed;
          continue;
        }
        case "--file": {
          const required = take();
          if (!required || required.value === "-") return ambiguousSemantics();
          parsed.patterns.push({ source: "file", value: required.value });
          index += required.consumed;
          continue;
        }
        case "--after-context":
        case "--before-context":
        case "--context": {
          const required = take();
          const count = required && nonNegativeInteger(required.value);
          if (count === undefined) return unsupportedOption();
          setContext(parsed, option.name, count);
          index += required.consumed;
          continue;
        }
        case "--max-count": {
          const required = take();
          const count = required && nonNegativeInteger(required.value);
          if (count === undefined) return unsupportedOption();
          parsed.maxResultsPerFile = count;
          index += required.consumed;
          continue;
        }
        case "--recursive":
        case "--dereference-recursive":
          if (option.attached) return unsupportedOption();
          parsed.recursive = true;
          continue;
        case "--directories": {
          const required = take();
          if (!required || required.value !== "recurse") return unsupportedOption();
          parsed.recursive = true;
          index += required.consumed;
          continue;
        }
        case "--include":
        case "--exclude":
        case "--exclude-dir": {
          const required = take();
          if (!required) return unsupportedOption();
          if (option.name === "--include") parsed.includeGlobs.push(required.value);
          else parsed.excludeGlobs.push(required.value);
          index += required.consumed;
          continue;
        }
        case "--binary-files": {
          const required = take();
          if (!required) return unsupportedOption();
          if (required.value === "text") parsed.binary = "include";
          else if (required.value === "without-match") parsed.binary = "exclude";
          else if (required.value === "binary") parsed.binary = "default";
          else return unsupportedOption();
          index += required.consumed;
          continue;
        }
        case "--color":
        case "--colour":
          if (
            option.attached &&
            !["always", "never", "auto"].includes(option.value ?? "")
          ) {
            return unsupportedOption();
          }
          continue;
        case "--group-separator":
        case "--label": {
          const required = take();
          if (!required) return unsupportedOption();
          index += required.consumed;
          continue;
        }
      }

      if (GREP_BOOLEAN_LONG_OPTIONS.has(option.name)) {
        if (option.attached) return unsupportedOption();
        if (option.name === "--text") parsed.binary = "include";
        continue;
      }
      return unsupportedOption();
    }

    if (arg.startsWith("-")) {
      const cluster = arg.slice(1);
      let consumedNext = 0;
      for (let offset = 0; offset < cluster.length; offset += 1) {
        const flag = cluster[offset]!;
        if (flag === "E" || flag === "F" || flag === "G" || flag === "P") {
          selectMatcher(
            flag === "E"
              ? "extended"
              : flag === "F"
                ? "fixed"
                : flag === "P"
                  ? "pcre2"
                  : "basic",
          );
          continue;
        }
        if (flag === "r" || flag === "R") {
          parsed.recursive = true;
          continue;
        }
        if (flag === "a") {
          parsed.binary = "include";
          continue;
        }
        if (flag === "I") {
          parsed.binary = "exclude";
          continue;
        }
        if (GREP_BOOLEAN_SHORT_OPTIONS.has(flag)) {
          continue;
        }

        if ("efABCm".includes(flag)) {
          const attached = cluster.slice(offset + 1);
          const value = attached || argv[index + 1];
          if (value === undefined) return unsupportedOption();
          consumedNext = attached ? 0 : 1;

          if (flag === "e") {
            parsed.patterns.push({ source: "argument", value });
          } else if (flag === "f") {
            if (value === "-") return ambiguousSemantics();
            parsed.patterns.push({ source: "file", value });
          } else if (flag === "A" || flag === "B" || flag === "C") {
            const count = nonNegativeInteger(value);
            if (count === undefined) return unsupportedOption();
            setShortContext(parsed, flag, count);
          } else if (flag === "m") {
            const count = nonNegativeInteger(value);
            if (count === undefined) return unsupportedOption();
            parsed.maxResultsPerFile = count;
          }

          offset = cluster.length;
          break;
        }

        return unsupportedOption();
      }
      index += consumedNext;
      continue;
    }

    parsed.operands.push(arg);
  }

  if (matcherConflict) return ambiguousSemantics();
  if (parsed.patterns.length === 0) {
    const pattern = parsed.operands.shift();
    if (pattern === undefined) return ambiguousSemantics();
    parsed.patterns.push({ source: "argument", value: pattern });
  }

  const syntax: SearchPatternSyntax = matcher === "fixed" ? "fixed" : "regex";
  return success(
    parsed,
    syntax,
    grepDialect(matcher, matcherWasSelected),
  );
}

function mutableSearchOptions(): MutableSearchOptions {
  return {
    patterns: [],
    operands: [],
    includeGlobs: [],
    excludeGlobs: [],
    fileTypes: [],
    excludeFileTypes: [],
    before: 0,
    after: 0,
    hasContext: false,
    recursive: false,
  };
}

function success(
  parsed: MutableSearchOptions,
  syntax: SearchPatternSyntax,
  dialect: SearchRegexDialect | undefined,
): SearchOptionParseResult {
  const filters = searchFilters(parsed);
  return {
    ok: true,
    value: {
      patterns: parsed.patterns,
      operands: parsed.operands,
      syntax,
      ...(dialect ? { dialect } : {}),
      ...(filters ? { filters } : {}),
      ...(parsed.hasContext
        ? { context: { before: parsed.before, after: parsed.after } }
        : {}),
      ...(parsed.maxResultsPerFile === undefined
        ? {}
        : { maxResultsPerFile: parsed.maxResultsPerFile }),
      recursive: parsed.recursive,
    },
  };
}

function searchFilters(
  parsed: MutableSearchOptions,
): SearchFilters | undefined {
  const filters: SearchFilters = {
    ...(parsed.includeGlobs.length > 0
      ? { includeGlobs: parsed.includeGlobs }
      : {}),
    ...(parsed.excludeGlobs.length > 0
      ? { excludeGlobs: parsed.excludeGlobs }
      : {}),
    ...(parsed.fileTypes.length > 0 ? { fileTypes: parsed.fileTypes } : {}),
    ...(parsed.excludeFileTypes.length > 0
      ? { excludeFileTypes: parsed.excludeFileTypes }
      : {}),
    ...(parsed.maxDepth === undefined ? {} : { maxDepth: parsed.maxDepth }),
    ...(parsed.hidden === undefined ? {} : { hidden: parsed.hidden }),
    ...(parsed.binary === undefined ? {} : { binary: parsed.binary }),
  };
  return Object.keys(filters).length > 0 ? filters : undefined;
}

function splitLongOption(arg: string): LongOption {
  const equals = arg.indexOf("=");
  return equals === -1
    ? { name: arg, attached: false }
    : {
      name: arg.slice(0, equals),
      value: arg.slice(equals + 1),
      attached: true,
    };
}

function takeRequiredValue(
  argv: string[],
  index: number,
  option: LongOption,
): RequiredValue | undefined {
  if (option.attached) return { value: option.value ?? "", consumed: 0 };
  const value = argv[index + 1];
  return value === undefined ? undefined : { value, consumed: 1 };
}

function setContext(
  parsed: MutableSearchOptions,
  option: "--after-context" | "--before-context" | "--context",
  count: number,
): void {
  if (option !== "--after-context") parsed.before = count;
  if (option !== "--before-context") parsed.after = count;
  parsed.hasContext = true;
}

function setShortContext(
  parsed: MutableSearchOptions,
  option: "A" | "B" | "C",
  count: number,
): void {
  if (option !== "A") parsed.before = count;
  if (option !== "B") parsed.after = count;
  parsed.hasContext = true;
}

function setBothContext(
  parsed: MutableSearchOptions,
  count: number,
): void {
  parsed.before = count;
  parsed.after = count;
  parsed.hasContext = true;
}

function addGlob(
  value: string,
  parsed: MutableSearchOptions,
): void {
  if (value.startsWith("!")) parsed.excludeGlobs.push(value.slice(1));
  else parsed.includeGlobs.push(value);
}

function applyUnrestricted(
  parsed: MutableSearchOptions,
  count: number,
): void {
  if (count >= 2) parsed.hidden = true;
  if (count >= 3) parsed.binary = "include";
}

function grepDialect(
  matcher: "basic" | "extended" | "fixed" | "pcre2",
  matcherWasSelected: boolean,
): SearchRegexDialect | undefined {
  if (matcher === "extended") return "extended";
  if (matcher === "pcre2") return "pcre2";
  if (matcherWasSelected && matcher === "basic") return "basic";
  return undefined;
}

function unsupportedOption(): SearchOptionParseResult {
  return { ok: false, reason: "unsupported_option" };
}

function ambiguousSemantics(): SearchOptionParseResult {
  return { ok: false, reason: "ambiguous_semantics" };
}

function nonNegativeInteger(value: string): number | undefined {
  if (!/^\d+$/.test(value)) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}
