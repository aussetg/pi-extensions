import path from "node:path";
import type {
  DecodedWord,
  ExpandedShellCommand,
  DynamicShellValue,
  ShellAnalysisOptions,
  ShellCdResolution,
  ShellExpansionBudget,
  ShellExpansionFailure,
  ShellExpansionResult,
  ShellPath,
  ShellRedirection,
  ShellState,
  ShellValue,
  ShellWordExpansion,
  ShellWordExpansionContext,
} from "./types.ts";
import type {
  ShellAssignmentSyntax,
  ShellCommandSyntax,
  ShellRedirectionSyntax,
  ShellWordPartSyntax,
  ShellWordSyntax,
} from "./analyze.ts";

type ExpandableWordSyntax = ShellWordSyntax | ShellWordPartSyntax;

type ExpandedFragment = {
  value: ShellValue;
  unquotedExpansionValues: string[];
};

const DEFAULT_IFS = " \t\n";

export function createInitialShellState(
  options: ShellAnalysisOptions = {},
): ShellState {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const source = options.env ?? process.env;
  const variables: Record<string, ShellValue> = {};

  for (const [name, value] of Object.entries(source)) {
    if (typeof value === "string") variables[name] = value;
  }
  variables.PWD = cwd;

  return { cwd, variables };
}

export function createShellExpansionBudget(
  maxExpandedWords: number,
): ShellExpansionBudget {
  return {
    maxExpandedWords: finiteNonNegativeInteger(maxExpandedWords),
    expandedWords: 0,
  };
}

export function expandShellWord(
  word: ShellWordSyntax,
  state: ShellState,
  budget: ShellExpansionBudget,
  context: ShellWordExpansionContext = "argument",
): ShellExpansionResult<ShellWordExpansion> {
  if (word.decoded) {
    const failure = consumeExpandedWords(budget, 1);
    return failure ?? { ok: true, value: { values: [expandDecodedWord(word.source, word.decoded, state)] } };
  }

  const fragment = expandWordSyntax(word, state, false);
  let value = fragment.value;

  if (typeof value === "string") {
    value = expandTildes(word, value, state);
  }

  if (
    typeof value === "string" &&
    expandsUnquotedFields(context) &&
    fragment.unquotedExpansionValues.some((item) => requiresWordSplitting(item, state))
  ) {
    value = dynamicValue(word.source, "word_splitting");
  }

  if (
    typeof value === "string" &&
    expandsUnquotedFields(context) &&
    (
      containsUnquotedGlobSyntax(word.source) ||
      fragment.unquotedExpansionValues.some(containsGlobCharacters)
    )
  ) {
    value = dynamicValue(word.source, "glob");
  }

  if (
    typeof value === "string" &&
    expandsUnquotedFields(context) &&
    containsUnquotedBraceExpansion(word.source)
  ) {
    value = dynamicValue(word.source, "unsupported_expansion");
  }

  const disappears =
    context === "argument" &&
    value === "" &&
    isBareUnquotedParameterExpansion(word);
  const values = disappears ? [] : [value];
  const budgetFailure = consumeExpandedWords(budget, values.length);
  if (budgetFailure) return budgetFailure;
  return { ok: true, value: { values } };
}

function expandDecodedWord(source: string, decoded: DecodedWord, state: ShellState): ShellValue {
  if ("dynamic" in decoded) return dynamicValue(source, decoded.dynamic);
  let value = "";
  for (const piece of decoded.pieces) {
    const part = typeof piece === "string" ? piece
      : Object.hasOwn(state.variables, piece.variable) ? state.variables[piece.variable]! : undefined;
    if (typeof part !== "string") return dynamicValue(source, part?.reason ?? "parameter_expansion");
    value += part;
  }
  return value;
}

export function expandShellWords(
  words: ShellWordSyntax[],
  state: ShellState,
  budget: ShellExpansionBudget,
  context: ShellWordExpansionContext = "argument",
): ShellExpansionResult<ShellValue[]> {
  const values: ShellValue[] = [];
  for (const word of words) {
    const expanded = expandShellWord(word, state, budget, context);
    if (expanded.ok === false) return expanded;
    values.push(...expanded.value.values);
  }
  return { ok: true, value: values };
}

export function applyShellAssignment(
  state: ShellState,
  assignment: ShellAssignmentSyntax,
  budget: ShellExpansionBudget,
): ShellExpansionResult<ShellState> {
  const expanded = assignment.value
    ? expandShellWord(assignment.value, state, budget, "assignment")
    : consumeEmptyAssignment(budget);
  if (expanded.ok === false) return expanded;

  const nextValue = expanded.value.values[0] ?? "";
  const value = assignment.append
    ? appendShellValues(state.variables[assignment.name] ?? "", nextValue, assignment.source)
    : nextValue;

  return {
    ok: true,
    value: {
      ...state,
      variables: {
        ...state.variables,
        [assignment.name]: value,
      },
    },
  };
}

export function applyShellAssignments(
  state: ShellState,
  assignments: ShellAssignmentSyntax[],
  budget: ShellExpansionBudget,
): ShellExpansionResult<ShellState> {
  let nextState = state;
  for (const assignment of assignments) {
    const applied = applyShellAssignment(nextState, assignment, budget);
    if (applied.ok === false) return applied;
    nextState = applied.value;
  }
  return { ok: true, value: nextState };
}

export function expandShellRedirection(
  redirection: ShellRedirectionSyntax,
  state: ShellState,
  budget: ShellExpansionBudget,
): ShellExpansionResult<ShellRedirection> {
  if (!redirection.target) {
    return {
      ok: true,
      value: {
        kind: redirection.redirectionKind,
        operator: redirection.operator,
        ...(redirection.fileDescriptor === undefined
          ? {}
          : { fileDescriptor: redirection.fileDescriptor }),
        ...(redirection.heredocBody === undefined
          ? {}
          : { heredocBody: redirection.heredocBody }),
      },
    };
  }

  const context = redirection.redirectionKind === "heredoc"
    ? "heredoc_delimiter"
    : redirection.redirectionKind === "here_string"
      ? "assignment"
      : "redirection";
  const expanded = expandShellWord(redirection.target, state, budget, context);
  if (expanded.ok === false) return expanded;

  return {
    ok: true,
    value: {
      kind: redirection.redirectionKind,
      operator: redirection.operator,
      ...(redirection.fileDescriptor === undefined
        ? {}
        : { fileDescriptor: redirection.fileDescriptor }),
      target: expanded.value.values[0] ?? "",
      ...(redirection.heredocBody === undefined
        ? {}
        : { heredocBody: redirection.heredocBody }),
    },
  };
}

export function expandShellRedirections(
  redirections: ShellRedirectionSyntax[],
  state: ShellState,
  budget: ShellExpansionBudget,
): ShellExpansionResult<ShellRedirection[]> {
  const expanded: ShellRedirection[] = [];
  for (const redirection of redirections) {
    const item = expandShellRedirection(redirection, state, budget);
    if (item.ok === false) return item;
    expanded.push(item.value);
  }
  return { ok: true, value: expanded };
}

export function expandShellCommand(
  command: ShellCommandSyntax,
  state: ShellState,
  budget: ShellExpansionBudget,
): ShellExpansionResult<ExpandedShellCommand> {
  const commandState = applyShellAssignments(state, command.assignments, budget);
  if (commandState.ok === false) return commandState;

  const commandWords = command.name
    ? [command.name, ...command.arguments]
    : command.arguments;
  const argv = expandShellWords(commandWords, state, budget, "argument");
  if (argv.ok === false) return argv;

  const redirections = expandShellRedirections(command.redirections, state, budget);
  if (redirections.ok === false) return redirections;

  return {
    ok: true,
    value: {
      argv: argv.value,
      redirections: redirections.value,
      commandState: commandState.value,
    },
  };
}

/**
 * Resolve the state after a supported literal `cd`, assuming the command
 * succeeds. Filesystem existence and permissions remain the interpreter's
 * responsibility.
 */
export function resolveLiteralCd(
  state: ShellState,
  args: ShellValue[],
  commandVariables: Readonly<Record<string, ShellValue>> = state.variables,
): ShellCdResolution {
  const operands: string[] = [];
  let afterDoubleDash = false;

  for (const arg of args) {
    if (typeof arg !== "string") {
      return {
        ok: false,
        reason: "dynamic_word",
        detail: `cd target is dynamic: ${arg.expression}`,
      };
    }
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-") && arg !== "-") {
      if (arg === "-L") continue;
      if (arg === "-P" || arg === "-e" || arg === "-@") {
        return {
          ok: false,
          reason: "ambiguous_semantics",
          detail: `cd ${arg} requires filesystem-aware path resolution`,
        };
      }
      return {
        ok: false,
        reason: "unsupported_option",
        detail: `unsupported cd option: ${arg}`,
      };
    }
    operands.push(arg);
  }

  if (operands.length > 1) {
    return {
      ok: false,
      reason: "ambiguous_semantics",
      detail: "cd has more than one directory operand",
    };
  }

  let target = operands[0];
  if (target === undefined) {
    const home = commandVariables.HOME;
    if (typeof home !== "string") {
      return {
        ok: false,
        reason: "dynamic_word",
        detail: "cd HOME is unresolved",
      };
    }
    target = home;
  } else if (target === "-") {
    const oldPwd = commandVariables.OLDPWD;
    if (typeof oldPwd !== "string") {
      return {
        ok: false,
        reason: "dynamic_word",
        detail: "cd OLDPWD is unresolved",
      };
    }
    target = oldPwd;
  }

  if (target.length === 0) {
    return {
      ok: false,
      reason: "ambiguous_semantics",
      detail: "cd target is empty",
    };
  }

  if (!path.isAbsolute(target) && !target.startsWith(".")) {
    const cdPath = commandVariables.CDPATH;
    if (cdPath !== undefined && (typeof cdPath !== "string" || cdPath.length > 0)) {
      return {
        ok: false,
        reason: "ambiguous_semantics",
        detail: "relative cd target depends on CDPATH",
      };
    }
  }

  const cwd = path.resolve(state.cwd, target);
  return {
    ok: true,
    target: cwd,
    state: {
      ...state,
      cwd,
      variables: {
        ...state.variables,
        OLDPWD: state.cwd,
        PWD: cwd,
      },
    },
  };
}

function expandWordSyntax(
  word: ExpandableWordSyntax,
  state: ShellState,
  quoted: boolean,
): ExpandedFragment {
  switch (wordType(word)) {
    case "word":
    case "number":
      return literalFragment(decodeUnquoted(word.source));
    case "raw_string":
      return literalFragment(stripMatchingQuotes(word.source, "'"));
    case "string":
      return expandComposite(word, state, true);
    case "concatenation":
      return expandComposite(word, state, quoted);
    case "simple_expansion":
      return expandParameter(word, state, quoted, false);
    case "expansion":
      return expandParameter(word, state, quoted, true);
    case "string_content":
      return literalFragment(decodeDoubleQuoted(word.source));
    case "heredoc_start":
      return literalFragment(removeDelimiterQuotes(word.source));
    case "ansi_c_string":
    case "arithmetic_expansion":
      return dynamicFragment(word.source, "unsupported_expansion");
    default:
      return dynamicFragment(word.source, "unsupported_expansion");
  }
}

function expandComposite(
  word: ExpandableWordSyntax,
  state: ShellState,
  quoted: boolean,
): ExpandedFragment {
  const children = wordChildren(word);
  if (children.length === 0) {
    if (wordType(word) === "string") {
      return literalFragment(decodeDoubleQuoted(stripMatchingQuotes(word.source, '"')));
    }
    return literalFragment("");
  }

  let value = "";
  const unquotedExpansionValues: string[] = [];
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index]!;
    const childQuoted = child.nodeType === "string" || child.nodeType === "raw_string"
      ? true
      : quoted;
    const expanded = expandWordSyntax(child, state, childQuoted);
    if (typeof expanded.value !== "string") {
      if (children.length === 1) return expanded;
      return dynamicFragment(word.source, expanded.value.reason);
    }
    value += expanded.value;
    unquotedExpansionValues.push(...expanded.unquotedExpansionValues);
  }
  return { value, unquotedExpansionValues };
}

function expandParameter(
  word: ExpandableWordSyntax,
  state: ShellState,
  quoted: boolean,
  braced: boolean,
): ExpandedFragment {
  const match = braced
    ? /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(word.source)
    : /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(word.source);
  if (!match) return dynamicFragment(word.source, "unsupported_expansion");

  const name = match[1]!;
  if (!Object.prototype.hasOwnProperty.call(state.variables, name)) {
    return dynamicFragment(word.source, "parameter_expansion");
  }

  const value = state.variables[name]!;
  if (typeof value !== "string") {
    return dynamicFragment(word.source, value.reason);
  }
  return {
    value,
    unquotedExpansionValues: quoted ? [] : [value],
  };
}

function expandTildes(
  word: ShellWordSyntax,
  value: string,
  state: ShellState,
): ShellPath {
  const leading = startsWithExpandableTilde(word.source);
  const assignment = assignmentTildeSource(word.source);
  if (!leading && assignment === undefined) return value;

  const home = state.variables.HOME;
  if (typeof home !== "string") {
    return dynamicValue(word.source, "parameter_expansion");
  }

  if (leading) {
    if (value === "~") return home;
    if (value.startsWith("~/")) return `${home}${value.slice(1)}`;
    return dynamicValue(word.source, "unsupported_expansion");
  }

  if (assignment === "complex") {
    return dynamicValue(word.source, "unsupported_expansion");
  }

  const equals = value.indexOf("=");
  if (equals < 1) return dynamicValue(word.source, "unsupported_expansion");
  const prefix = value.slice(0, equals + 1);
  const fields = value.slice(equals + 1).split(":");
  const expanded = fields.map((field) => {
    if (field === "~") return home;
    if (field.startsWith("~/")) return `${home}${field.slice(1)}`;
    return field;
  });
  if (expanded.some((field) => /^~[^/]/.test(field))) {
    return dynamicValue(word.source, "unsupported_expansion");
  }
  return `${prefix}${expanded.join(":")}`;
}

function assignmentTildeSource(source: string): "simple" | "complex" | undefined {
  const assignment = /^[A-Za-z_][A-Za-z0-9_]*=(.*)$/.exec(source);
  if (!assignment) return undefined;
  const value = assignment[1]!;
  if (!/(?:^|:)~/.test(value)) return undefined;
  if (/['"\\$`]/.test(value)) return "complex";
  return "simple";
}

function startsWithExpandableTilde(source: string): boolean {
  return source === "~" || source.startsWith("~/") || /^~[^/'"]/.test(source);
}

function isBareUnquotedParameterExpansion(word: ShellWordSyntax): boolean {
  return word.form === "simple_expansion" || word.form === "expansion";
}

function expandsUnquotedFields(context: ShellWordExpansionContext): boolean {
  return context === "argument" || context === "redirection";
}

function decodeUnquoted(source: string): string {
  let value = "";
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (char !== "\\") {
      value += char;
      continue;
    }
    const next = source[index + 1];
    if (next === undefined) {
      value += char;
      continue;
    }
    if (next === "\n") {
      index += 1;
      continue;
    }
    if (next === "\r" && source[index + 2] === "\n") {
      index += 2;
      continue;
    }
    value += next;
    index += 1;
  }
  return value;
}

function requiresWordSplitting(value: string, state: ShellState): boolean {
  if (value.length === 0) return false;
  const configured = state.variables.IFS;
  if (configured !== undefined && typeof configured !== "string") return true;
  const ifs = typeof configured === "string" ? configured : DEFAULT_IFS;
  return [...value].some((char) => ifs.includes(char));
}

function containsGlobCharacters(value: string): boolean {
  return /[*?\[]/.test(value);
}

function containsUnquotedGlobSyntax(source: string): boolean {
  return scanUnquoted(source, (char) => char === "*" || char === "?" || char === "[");
}

function containsUnquotedBraceExpansion(source: string): boolean {
  let depth = 0;
  let commaAtDepth = false;
  return scanUnquoted(source, (char) => {
    if (char === "{") {
      depth += 1;
      return false;
    }
    if (char === "," && depth > 0) {
      commaAtDepth = true;
      return false;
    }
    if (char === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && commaAtDepth) return true;
    }
    return false;
  });
}

function scanUnquoted(
  source: string,
  predicate: (char: string) => boolean,
): boolean {
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (char === "\\" && quote !== "'") {
      index += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (predicate(char)) return true;
  }
  return false;
}

function decodeDoubleQuoted(source: string): string {
  let value = "";
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (char !== "\\") {
      value += char;
      continue;
    }
    const next = source[index + 1];
    if (next === undefined) {
      value += char;
      continue;
    }
    if (next === "\n") {
      index += 1;
      continue;
    }
    if (next === "\r" && source[index + 2] === "\n") {
      index += 2;
      continue;
    }
    if (next === "$" || next === "`" || next === '"' || next === "\\") {
      value += next;
      index += 1;
      continue;
    }
    value += char;
  }
  return value;
}

function stripMatchingQuotes(source: string, quote: "'" | '"'): string {
  return source.startsWith(quote) && source.endsWith(quote)
    ? source.slice(1, -1)
    : source;
}

function removeDelimiterQuotes(source: string): string {
  if (
    (source.startsWith("'") && source.endsWith("'")) ||
    (source.startsWith('"') && source.endsWith('"'))
  ) {
    return decodeUnquoted(source.slice(1, -1));
  }
  return decodeUnquoted(source);
}

function literalFragment(value: string): ExpandedFragment {
  return { value, unquotedExpansionValues: [] };
}

function dynamicFragment(
  expression: string,
  reason: DynamicShellValue["reason"],
): ExpandedFragment {
  return {
    value: dynamicValue(expression, reason),
    unquotedExpansionValues: [],
  };
}

function dynamicValue(
  expression: string,
  reason: DynamicShellValue["reason"],
): DynamicShellValue {
  return { kind: "dynamic", expression, reason };
}

function appendShellValues(
  left: ShellValue,
  right: ShellValue,
  expression: string,
): ShellValue {
  if (typeof left === "string" && typeof right === "string") return left + right;
  const reason = typeof left !== "string" ? left.reason : (right as DynamicShellValue).reason;
  return dynamicValue(expression, reason);
}

function consumeEmptyAssignment(
  budget: ShellExpansionBudget,
): ShellExpansionResult<ShellWordExpansion> {
  const failure = consumeExpandedWords(budget, 1);
  return failure ?? { ok: true, value: { values: [""] } };
}

function consumeExpandedWords(
  budget: ShellExpansionBudget,
  count: number,
): ShellExpansionFailure | undefined {
  if (budget.expandedWords + count > budget.maxExpandedWords) {
    return {
      ok: false,
      reason: "analysis_limit",
      detail:
        `word expansion exceeds ${budget.maxExpandedWords} expanded words`,
    };
  }
  budget.expandedWords += count;
  return undefined;
}

function finiteNonNegativeInteger(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

function wordType(word: ExpandableWordSyntax): string {
  return "form" in word ? word.form : word.nodeType;
}

function wordChildren(word: ExpandableWordSyntax): ShellWordPartSyntax[] {
  return "parts" in word ? word.parts : word.children;
}
