import { createRequire } from "node:module";
import { adaptShellCommand } from "./adapters.ts";
import {
  applyShellAssignment,
  createInitialShellState,
  createShellExpansionBudget,
  expandShellCommand,
  expandShellRedirections,
  resolveLiteralCd,
} from "./expand.ts";
import { parseFish } from "./fish.ts";
import { literalText, ShellFrontendError } from "./frontend.ts";
import { parseNu } from "./nu.ts";
import {
  normalizeShellControlFlow,
  shellEventsFromControlFlow,
  shellEventsFromStream,
} from "./normalize.ts";
import type {
  AbstractShellStream,
  DecodedWord,
  RedirectionKind,
  ShellAnalysis,
  ShellCompleteness,
  ShellControlFlowNode,
  ShellEffects,
  ShellEvent,
  ShellExecution,
  ShellExpansionBudget,
  ShellAnalysisLimits,
  ShellAnalysisOptions,
  ShellState,
  UnknownReason,
} from "./types.ts";

const nodeRequire = createRequire(import.meta.url);
const { loadGrammar } = nodeRequire("../tree-sitter-grammar.cjs") as {
  loadGrammar(packageName: string, exportName?: string): unknown;
};
const SHELL_PARSE_CACHE_MAX_ENTRIES = 512;
const shellParseCache = new Map<string, ShellParseResult>();

export const DEFAULT_SHELL_ANALYSIS_LIMITS: ShellAnalysisLimits = {
  maxCommandChars: 16 * 1024,
  maxAstNodes: 10_000,
  maxPipelineStages: 64,
  maxExpandedWords: 512,
  maxEvents: 256,
};

export interface ShellSourceSpan {
  /** Zero-based JavaScript string indexes; end is exclusive. */
  start: number;
  end: number;
}

interface ShellSourceSyntax {
  source: string;
  span: ShellSourceSpan;
}

export interface ShellWordPartSyntax extends ShellSourceSyntax {
  nodeType: string;
  children: ShellWordPartSyntax[];
}

/**
 * A shell word before expansion. The frontend deliberately retains syntax
 * rather than deciding whether expansion is safe.
 */
export interface ShellWordSyntax extends ShellSourceSyntax {
  kind: "word";
  form: string;
  parts: ShellWordPartSyntax[];
  /** fish and nu words: `form` and `parts` describe Bash syntax only. */
  decoded?: DecodedWord;
}

export interface ShellAssignmentSyntax extends ShellSourceSyntax {
  kind: "assignment";
  name: string;
  append: boolean;
  value?: ShellWordSyntax;
}

export interface ShellRedirectionSyntax extends ShellSourceSyntax {
  kind: "redirection";
  redirectionKind: RedirectionKind;
  operator: string;
  fileDescriptor?: number;
  target?: ShellWordSyntax;
  heredocBody?: string;
}

export interface ShellCommandSyntax extends ShellSourceSyntax {
  kind: "command";
  assignments: ShellAssignmentSyntax[];
  name?: ShellWordSyntax;
  arguments: ShellWordSyntax[];
  redirections: ShellRedirectionSyntax[];
}

export interface ShellAndOrSyntax extends ShellSourceSyntax {
  kind: "and_or";
  operator: "&&" | "||";
  left: ShellStatementSyntax;
  right: ShellStatementSyntax;
}

export interface ShellPipelineSyntax extends ShellSourceSyntax {
  kind: "pipeline";
  stages: ShellStatementSyntax[];
  operators: Array<"|" | "|&">;
}

export interface ShellSubshellSyntax extends ShellSourceSyntax {
  kind: "subshell";
  body: ShellStatementSyntax[];
}

export interface ShellGroupSyntax extends ShellSourceSyntax {
  kind: "group";
  body: ShellStatementSyntax[];
}

export interface ShellRedirectedStatementSyntax extends ShellSourceSyntax {
  kind: "redirected";
  body?: ShellStatementSyntax;
  redirections: ShellRedirectionSyntax[];
}

export interface ShellNegatedSyntax extends ShellSourceSyntax {
  kind: "negated";
  body: ShellStatementSyntax;
}

/** The last stages of a nu pipeline: they reshape the data, and read nothing else. */
export interface ShellQuerySyntax extends ShellSourceSyntax {
  kind: "query";
}

export type ShellStatementSyntax =
  | ShellAssignmentSyntax
  | ShellCommandSyntax
  | ShellAndOrSyntax
  | ShellPipelineSyntax
  | ShellSubshellSyntax
  | ShellGroupSyntax
  | ShellRedirectedStatementSyntax
  | ShellNegatedSyntax
  | ShellQuerySyntax;

export interface ShellScriptSyntax extends ShellSourceSyntax {
  kind: "script";
  body: ShellStatementSyntax[];
  astNodes: number;
}

export interface ShellParseSuccess {
  ok: true;
  script: ShellScriptSyntax;
}

export interface ShellParseFailure {
  ok: false;
  reason: Extract<UnknownReason, "parse_error" | "analysis_limit" | "unsupported_syntax">;
  command: string;
  detail: string;
  nodeType?: string;
  span?: ShellSourceSpan;
}

export type ShellParseResult = ShellParseSuccess | ShellParseFailure;

type Interpretation = {
  state: ShellState;
  stdout: AbstractShellStream;
  streamExecution: ShellExecution;
  events: ShellEvent[];
  controlFlow?: ShellControlFlowNode[];
  completeness: ShellCompleteness;
  effects: ShellEffects;
  /** `cd` assumptions that exit status 0 of this statement confirms. */
  confirms?: number[];
};

let nextCdAssumptionId = 0;

type TreeSitterNode = {
  type: string;
  text: string;
  startIndex: number;
  endIndex: number;
  childCount: number;
  hasError: boolean;
  isMissing?: boolean;
  isNamed: boolean;
  children: TreeSitterNode[];
  namedChildren: TreeSitterNode[];
  childForFieldName: (name: string) => TreeSitterNode | null;
};

type TreeSitterTree = {
  rootNode: TreeSitterNode;
  delete?: () => void;
};

type TreeSitterParser = {
  setLanguage: (language: unknown) => void;
  parse: (source: string) => TreeSitterTree | null;
};

type TreeSitterParserConstructor = new () => TreeSitterParser;

type FrontendContext = {
  source: string;
  limits: ShellAnalysisLimits;
};

let bashParser: TreeSitterParser | null | undefined;

const WORD_NODE_TYPES = new Set([
  "word",
  "number",
  "string",
  "raw_string",
  "ansi_c_string",
  "concatenation",
  "simple_expansion",
  "expansion",
  "arithmetic_expansion",
  "heredoc_start",
]);

const REDIRECTION_NODE_TYPES = new Set([
  "file_redirect",
  "heredoc_redirect",
  "herestring_redirect",
]);

const FILE_REDIRECTION_OPERATORS = new Set([
  "<",
  ">",
  ">>",
  ">|",
  "<>",
  "<&",
  ">&",
  "&>",
  "&>>",
]);

const FORBIDDEN_WORD_NODE_TYPES = new Set([
  "command_substitution",
  "process_substitution",
]);

/**
 * Parse the supported shell syntax into a small, serializable tree.
 *
 * This is only the syntax frontend. It does not expand words, interpret
 * commands, or emit ShellAnalysis events.
 */
export function parseShellScript(
  command: string,
  options: ShellAnalysisOptions = {},
): ShellParseResult {
  const limits = resolveShellAnalysisLimits(options.limits);
  if (command.length > limits.maxCommandChars) {
    return failure(
      command,
      "analysis_limit",
      `command has ${command.length} characters; limit is ${limits.maxCommandChars}`,
    );
  }

  if (options.shell === "fish" || options.shell === "nu") {
    try {
      const { body, tokens } = (options.shell === "fish" ? parseFish : parseNu)(command, limits);
      const span = { start: 0, end: command.length };
      return { ok: true, script: { kind: "script", source: command, span, body, astNodes: tokens } };
    } catch (error) {
      if (!(error instanceof ShellFrontendError)) throw error;
      return failure(command, error.reason, error.message, error.node);
    }
  }

  const parser = getBashParser();
  if (!parser) {
    return failure(command, "parse_error", "tree-sitter-bash is unavailable");
  }

  let tree: TreeSitterTree | null = null;
  try {
    tree = parser.parse(command);
    const root = tree?.rootNode;
    if (!root || root.type !== "program") {
      return failure(command, "parse_error", "tree-sitter-bash did not return a program");
    }

    const badNode = firstParseError(root);
    if (root.hasError || badNode) {
      const node = badNode ?? root;
      return failure(
        command,
        "parse_error",
        node.isMissing ? `missing ${node.type}` : `unexpected ${node.type}`,
        node,
      );
    }

    const astNodes = countAstNodes(root, limits.maxAstNodes);
    if (astNodes > limits.maxAstNodes) {
      return failure(
        command,
        "analysis_limit",
        `syntax tree exceeds ${limits.maxAstNodes} nodes`,
        root,
      );
    }

    const context: FrontendContext = { source: command, limits };
    const body = parseStatementContainer(root, context, new Set([";"]));
    return {
      ok: true,
      script: {
        kind: "script",
        source: command,
        span: spanOf(root),
        body,
        astNodes,
      },
    };
  } catch (error) {
    if (error instanceof ShellFrontendError) {
      return failure(command, error.reason, error.message, error.node);
    }
    return failure(
      command,
      "parse_error",
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    tree?.delete?.();
  }
}

/**
 * Statically analyze the supported shell subset.
 *
 * This function never participates in command execution. Unsupported syntax,
 * dynamic command names, and unknown command semantics produce explicit
 * unknown events rather than guessed paths or patterns.
 */
export function analyzeShellCommand(
  command: string,
  options: ShellAnalysisOptions = {},
): ShellAnalysis {
  const limits = resolveShellAnalysisLimits(options.limits);
  const parsed = cachedShellScript(command, { ...options, limits });
  if (parsed.ok === false) {
    return conservativeShellAnalysis(command, parsed.reason);
  }

  const budget = createShellExpansionBudget(limits.maxExpandedWords);
  const initial: ShellState = {
    ...createInitialShellState(options),
    ...(options.shell === "nu" ? { stopsOnFailure: true } : {}),
  };
  const interpreted = interpretSequence(
    parsed.script.body,
    initial,
    "always",
    budget,
  );
  if (interpreted.events.length > limits.maxEvents) {
    return conservativeShellAnalysis(command, "analysis_limit");
  }

  const controlFlow = normalizeShellControlFlow(
    interpreted.controlFlow ?? shellActionFlow(interpreted.events),
  );
  const events = shellEventsFromControlFlow(controlFlow);
  const failure = sequenceFailure(parsed.script.body, options.shell === "nu");
  return {
    events,
    completeness: interpreted.completeness,
    effects: interpreted.effects,
    ...(failure === "last" || failure === "some" ? { emptySearchStatus: failure } : {}),
    ...(controlFlow.some(controlFlowContainsBranch)
      ? {
        controlFlow,
        ...(sequenceSuccessRunsAll(parsed.script.body)
          ? { successRunsAll: true as const }
          : {}),
      }
      : {}),
  };
}

/**
 * A sequence's status is its last statement's status, so only that
 * statement may contain `&&`: in `a && b; c`, success of `c` says nothing
 * about `b`. This works on syntax because statements without events
 * (`a && b; true`) still decide the status.
 */
function sequenceSuccessRunsAll(body: ShellStatementSyntax[]): boolean {
  const last = body.at(-1);
  return last !== undefined &&
    body.slice(0, -1).every(isUnconditional) &&
    successRunsAll(last);
}

function successRunsAll(statement: ShellStatementSyntax): boolean {
  switch (statement.kind) {
    case "and_or":
      return statement.operator === "&&" &&
        successRunsAll(statement.left) &&
        successRunsAll(statement.right);
    case "redirected":
      return statement.body === undefined || successRunsAll(statement.body);
    case "group":
    case "subshell":
      return sequenceSuccessRunsAll(statement.body);
    default:
      // Pipeline stages all run whatever their status; `! (a && b)`
      // succeeds exactly when the chain stopped early.
      return isUnconditional(statement);
  }
}

/**
 * What exit status 1 of a summarized statement means: a search that found
 * nothing ("last", "some": see ShellAnalysis), a failure that prints an error
 * ("reported"), or one that may stay silent.
 */
type StatusOne = "last" | "some" | "reported" | "silent";

/** nu stops at the first failure; elsewhere the last statement decides. */
function sequenceFailure(body: ShellStatementSyntax[], stopsOnFailure: boolean): StatusOne {
  const failures = (stopsOnFailure ? body : body.slice(-1)).map((statement) => statusOne(statement, stopsOnFailure));
  return failures.length === 0 ? "silent" : failures.reduce(chainedFailure);
}

/** `left && right` */
function chainedFailure(left: StatusOne, right: StatusOne): StatusOne {
  if (left === "silent" || right === "silent") return "silent";
  if (left === "reported") return right;
  return "some";
}

function statusOne(statement: ShellStatementSyntax, stopsOnFailure: boolean): StatusOne {
  switch (statement.kind) {
    case "assignment":
    case "query":
      return "reported";
    case "command":
      return commandFailure(statement, statement.redirections);
    case "redirected":
      return statement.body?.kind === "command" ? commandFailure(statement.body, statement.redirections) : "silent";
    case "pipeline": {
      const stages = statement.stages.map((stage) => statusOne(stage, stopsOnFailure));
      if (stages.includes("silent")) return "silent";
      return stages.some((stage) => stage !== "reported") ? "last" : "reported";
    }
    case "and_or": {
      const left = statusOne(statement.left, stopsOnFailure);
      const right = statusOne(statement.right, stopsOnFailure);
      if (statement.operator === "&&") return chainedFailure(left, right);
      // Both sides failed: the left one must have found nothing too.
      return left === "last" || left === "some" ? right : "silent";
    }
    case "group":
    case "subshell":
      return sequenceFailure(statement.body, stopsOnFailure);
    case "negated":
      return "silent";
  }
}

function commandFailure(command: ShellCommandSyntax, redirections: ShellRedirectionSyntax[]): StatusOne {
  const text = (word: ShellWordSyntax | undefined) => word?.decoded ? literalText(word) : word?.source;
  const name = text(command.name);
  // These exit with 2 or more when something is wrong, unlike most commands.
  if (/^(?:rg|[ef]?grep)$/.test(name ?? "")) return "last";
  if (name === "git" && command.arguments.some((word) => text(word) === "grep")) return "last";
  const hidesErrors = [...command.redirections, ...redirections]
    .some(({ fileDescriptor, operator }) => fileDescriptor === 2 || operator.startsWith("&>"));
  return hidesErrors || name === "false" ? "silent" : "reported";
}

function isUnconditional(statement: ShellStatementSyntax): boolean {
  switch (statement.kind) {
    case "assignment":
    case "command":
    case "query":
      return true;
    case "and_or":
      return false;
    case "pipeline":
      return statement.stages.every(isUnconditional);
    case "group":
    case "subshell":
      return statement.body.every(isUnconditional);
    case "redirected":
      return statement.body === undefined || isUnconditional(statement.body);
    case "negated":
      return isUnconditional(statement.body);
  }
}

function cachedShellScript(
  command: string,
  options: ShellAnalysisOptions,
): ShellParseResult {
  const limits = resolveShellAnalysisLimits(options.limits);
  const key = [
    options.shell ?? "bash",
    limits.maxCommandChars,
    limits.maxAstNodes,
    limits.maxPipelineStages,
    command,
  ].join("\0");
  const cached = shellParseCache.get(key);
  if (cached) {
    shellParseCache.delete(key);
    shellParseCache.set(key, cached);
    return cached;
  }

  const parsed = parseShellScript(command, { ...options, limits });
  shellParseCache.set(key, parsed);
  while (shellParseCache.size > SHELL_PARSE_CACHE_MAX_ENTRIES) {
    const oldest = shellParseCache.keys().next().value;
    if (typeof oldest !== "string") break;
    shellParseCache.delete(oldest);
  }
  return parsed;
}

export function resolveShellAnalysisLimits(
  overrides: Partial<ShellAnalysisLimits> | undefined,
): ShellAnalysisLimits {
  return {
    maxCommandChars: boundedLimit(
      overrides?.maxCommandChars,
      DEFAULT_SHELL_ANALYSIS_LIMITS.maxCommandChars,
      0,
    ),
    maxAstNodes: boundedLimit(
      overrides?.maxAstNodes,
      DEFAULT_SHELL_ANALYSIS_LIMITS.maxAstNodes,
      1,
    ),
    maxPipelineStages: boundedLimit(
      overrides?.maxPipelineStages,
      DEFAULT_SHELL_ANALYSIS_LIMITS.maxPipelineStages,
      1,
    ),
    maxExpandedWords: boundedLimit(
      overrides?.maxExpandedWords,
      DEFAULT_SHELL_ANALYSIS_LIMITS.maxExpandedWords,
      1,
    ),
    maxEvents: boundedLimit(
      overrides?.maxEvents,
      DEFAULT_SHELL_ANALYSIS_LIMITS.maxEvents,
      1,
    ),
  };
}

function interpretSequence(
  statements: ShellStatementSyntax[],
  initialState: ShellState,
  execution: ShellExecution,
  budget: ShellExpansionBudget,
): Interpretation {
  let state = initialState;
  const events: ShellEvent[] = [];
  const controlFlow: ShellControlFlowNode[] = [];
  let completeness: ShellCompleteness = "complete";
  let effects: ShellEffects = "read_only";
  let confirms: number[] | undefined;

  for (const statement of statements) {
    const interpreted = interpretStatement(
      statement,
      state,
      execution,
      budget,
    );
    state = interpreted.state;
    confirms = interpreted.confirms;
    const streamEvents = shellEventsFromStream(
      interpreted.stdout,
      interpreted.streamExecution,
      interpreted.state,
    );
    const statementEvents = [...interpreted.events, ...streamEvents];
    events.push(...statementEvents);
    controlFlow.push(
      ...(interpreted.controlFlow
        ? [
          ...interpreted.controlFlow,
          ...shellActionFlow(streamEvents),
        ]
        : shellActionFlow(statementEvents)),
    );
    completeness = combineCompleteness(completeness, interpreted.completeness);
    effects = combineEffects(effects, interpreted.effects);
  }

  return {
    state,
    stdout: { type: "empty" },
    streamExecution: execution,
    events,
    controlFlow,
    completeness,
    effects,
    confirms,
  };
}

function interpretStatement(
  statement: ShellStatementSyntax,
  state: ShellState,
  execution: ShellExecution,
  budget: ShellExpansionBudget,
): Interpretation {
  switch (statement.kind) {
    case "assignment":
      return interpretAssignment(statement, state, execution, budget);
    case "command":
      return interpretCommand(statement, state, execution, budget, []);
    case "pipeline":
      return interpretPipeline(statement, state, execution, budget);
    case "and_or":
      return interpretAndOr(statement, state, execution, budget);
    case "group":
      return interpretSequence(statement.body, state, execution, budget);
    case "subshell": {
      const interpreted = interpretSequence(
        statement.body,
        state,
        execution,
        budget,
      );
      return { ...interpreted, state, confirms: undefined };
    }
    case "redirected":
      return interpretRedirected(statement, state, execution, budget);
    case "negated":
      // `!` inverts the status, so success no longer confirms a `cd`.
      return {
        ...interpretStatement(statement.body, state, execution, budget),
        confirms: undefined,
      };
    case "query":
      // Only parsed as a stage, after its source.
      return unknownInterpretation(statement.source, state, execution, "unsupported_syntax");
  }
}

function interpretAssignment(
  assignment: ShellAssignmentSyntax,
  state: ShellState,
  execution: ShellExecution,
  budget: ShellExpansionBudget,
): Interpretation {
  const applied = applyShellAssignment(state, assignment, budget);
  if (applied.ok === false) {
    return unknownInterpretation(
      assignment.source,
      state,
      execution,
      applied.reason,
    );
  }
  return {
    state: applied.value,
    stdout: { type: "empty" },
    streamExecution: execution,
    events: [],
    completeness: "complete",
    effects: "read_only",
  };
}

function interpretCommand(
  command: ShellCommandSyntax,
  state: ShellState,
  execution: ShellExecution,
  budget: ShellExpansionBudget,
  extraRedirections: ShellRedirectionSyntax[],
  stdin: AbstractShellStream = { type: "empty" },
  pipelineStage = false,
): Interpretation {
  const expanded = expandShellCommand(command, state, budget);
  if (expanded.ok === false) {
    return unknownInterpretation(
      command.source,
      state,
      execution,
      expanded.reason,
    );
  }

  let redirections = expanded.value.redirections;
  if (extraRedirections.length > 0) {
    const extra = expandShellRedirections(extraRedirections, state, budget);
    if (extra.ok === false) {
      return unknownInterpretation(
        command.source,
        state,
        execution,
        extra.reason,
      );
    }
    redirections = [...redirections, ...extra.value];
  }

  const commandName = expanded.value.argv[0];
  if (commandName === "cd") {
    if (redirections.length > 0) {
      return unknownInterpretation(
        command.source,
        state,
        execution,
        "ambiguous_semantics",
      );
    }
    const resolved = resolveLiteralCd(
      state,
      expanded.value.argv.slice(1),
      expanded.value.commandState.variables,
    );
    if (resolved.ok === false) {
      return unknownInterpretation(
        command.source,
        state,
        execution,
        resolved.reason,
      );
    }
    if (execution !== "always") {
      return {
        state,
        stdout: { type: "empty" },
        streamExecution: execution,
        events: [],
        completeness: "partial",
        effects: "read_only",
      };
    }
    // `cd` can fail. Later relative paths assume it did not until an `&&`
    // makes their execution depend on its success.
    if (state.stopsOnFailure) {
      return {
        state: resolved.state,
        stdout: { type: "empty" },
        streamExecution: execution,
        events: [],
        completeness: "complete",
        effects: "read_only",
      };
    }
    const assumption = { id: nextCdAssumptionId++, command: command.source };
    return {
      state: {
        ...resolved.state,
        cdAssumptions: [...(state.cdAssumptions ?? []), assumption],
      },
      stdout: { type: "empty" },
      streamExecution: execution,
      events: [],
      completeness: "complete",
      effects: "read_only",
      confirms: [assumption.id],
    };
  }

  const adapted = adaptShellCommand({
    command: command.source,
    argv: expanded.value.argv,
    redirections,
    stdin,
    state: expanded.value.commandState,
    execution,
    pipelineStage,
  });
  return {
    state,
    stdout: adapted.stdout,
    streamExecution: execution,
    events: adapted.events,
    completeness: adapted.completeness,
    effects: adapted.effects,
  };
}

function interpretPipeline(
  pipeline: ShellPipelineSyntax,
  state: ShellState,
  execution: ShellExecution,
  budget: ShellExpansionBudget,
): Interpretation {
  if (pipeline.operators.some((operator) => operator === "|&")) {
    return unknownInterpretation(
      pipeline.source,
      state,
      execution,
      "ambiguous_semantics",
    );
  }

  let stdin: AbstractShellStream = { type: "empty" };
  const events: ShellEvent[] = [];
  let completeness: ShellCompleteness = "complete";
  let effects: ShellEffects = "read_only";

  for (const stage of pipeline.stages) {
    const interpreted = interpretPipelineStage(
      stage,
      state,
      execution,
      budget,
      stdin,
    );
    stdin = interpreted.stdout;
    events.push(...interpreted.events);
    completeness = combineCompleteness(completeness, interpreted.completeness);
    effects = combineEffects(effects, interpreted.effects);
  }

  return {
    state,
    stdout: stdin,
    streamExecution: execution,
    events,
    completeness,
    effects,
  };
}

function interpretPipelineStage(
  stage: ShellStatementSyntax,
  state: ShellState,
  execution: ShellExecution,
  budget: ShellExpansionBudget,
  stdin: AbstractShellStream,
): Interpretation {
  if (stage.kind === "command") {
    return interpretCommand(stage, state, execution, budget, [], stdin, true);
  }
  if (
    stage.kind === "redirected" &&
    stage.body?.kind === "command"
  ) {
    return interpretCommand(
      stage.body,
      state,
      execution,
      budget,
      stage.redirections,
      stdin,
      true,
    );
  }
  if (stage.kind === "query") {
    const stdout = queriedStream(stdin, stage.source);
    if (!stdout) return unknownInterpretation(stage.source, state, execution, "ambiguous_semantics");
    return {
      state, stdout, streamExecution: execution, events: [], completeness: "complete", effects: "read_only",
    };
  }
  if (stage.kind === "negated") {
    return interpretPipelineStage(
      stage.body,
      state,
      execution,
      budget,
      stdin,
    );
  }
  return unknownInterpretation(
    stage.source,
    state,
    execution,
    "unsupported_syntax",
  );
}

function queriedStream(stream: AbstractShellStream, source: string): AbstractShellStream | undefined {
  const query = source.trim().replace(/\s+/g, " ");
  switch (stream.type) {
    case "file_lines":
    case "derived":
      return { ...stream, sources: stream.sources.map((file) => ({ ...file, query })) };
    case "search_results":
    case "file_paths":
      return { ...stream, query };
    default:
      return undefined;
  }
}

function interpretAndOr(
  statement: ShellAndOrSyntax,
  state: ShellState,
  execution: ShellExecution,
  budget: ShellExpansionBudget,
): Interpretation {
  const left = interpretStatement(
    statement.left,
    state,
    execution,
    budget,
  );
  const conditional: ShellExecution = "conditional";
  // The right side of `&&` runs only after the left side succeeded, which
  // confirms the left side's `cd` commands for it. The right side of `||`
  // runs after a failure, so its paths keep assuming those `cd` commands.
  const leftConfirms = new Set(left.confirms ?? []);
  const rightState: ShellState = statement.operator === "&&" && leftConfirms.size > 0
    ? {
      ...left.state,
      cdAssumptions: (left.state.cdAssumptions ?? [])
        .filter((item) => !leftConfirms.has(item.id)),
    }
    : left.state;
  const right = interpretStatement(
    statement.right,
    rightState,
    conditional,
    budget,
  );
  const leftStreamEvents = shellEventsFromStream(
    left.stdout,
    left.streamExecution,
    left.state,
  );
  const rightStreamEvents = shellEventsFromStream(
    right.stdout,
    right.streamExecution,
    right.state,
  );
  const leftEvents = [...left.events, ...leftStreamEvents];
  const rightEvents = [...right.events, ...rightStreamEvents];
  const leftFlow = left.controlFlow
    ? [...left.controlFlow, ...shellActionFlow(leftStreamEvents)]
    : shellActionFlow(leftEvents);
  const rightFlow = right.controlFlow
    ? [...right.controlFlow, ...shellActionFlow(rightStreamEvents)]
    : shellActionFlow(rightEvents);

  return {
    state: left.state,
    stdout: { type: "empty" },
    streamExecution: conditional,
    events: [...leftEvents, ...rightEvents],
    controlFlow: [{
      kind: "and_or",
      operator: statement.operator,
      leftCommand: statement.left.source,
      leftStatus: leftFlow.length > 0 && statementStatusIsVisibleAction(statement.left)
        ? "action"
        : "expression",
      left: leftFlow,
      right: rightFlow,
    }],
    completeness: combineCompleteness(left.completeness, right.completeness),
    effects: combineEffects(left.effects, right.effects),
    ...(statement.operator === "&&"
      ? { confirms: [...leftConfirms, ...(right.confirms ?? [])] }
      : {}),
  };
}

function shellActionFlow(events: ShellEvent[]): ShellControlFlowNode[] {
  return events.map((event) => ({ kind: "action", event }));
}

function controlFlowContainsBranch(node: ShellControlFlowNode): boolean {
  if (node.kind === "action") return false;
  return true;
}

function statementStatusIsVisibleAction(
  statement: ShellStatementSyntax,
): boolean {
  return statement.kind === "command" ||
    statement.kind === "pipeline" ||
    (statement.kind === "redirected" && statement.body?.kind === "command");
}

function interpretRedirected(
  statement: ShellRedirectedStatementSyntax,
  state: ShellState,
  execution: ShellExecution,
  budget: ShellExpansionBudget,
): Interpretation {
  if (statement.body?.kind === "command") {
    return interpretCommand(
      statement.body,
      state,
      execution,
      budget,
      statement.redirections,
    );
  }
  if (statement.body === undefined) {
    const expanded = expandShellRedirections(
      statement.redirections,
      state,
      budget,
    );
    if (expanded.ok === false) {
      return unknownInterpretation(
        statement.source,
        state,
        execution,
        expanded.reason,
      );
    }
    const adapted = adaptShellCommand({
      command: statement.source,
      argv: [":"],
      redirections: expanded.value,
      stdin: { type: "empty" },
      state,
      execution,
      pipelineStage: false,
    });
    return {
      state,
      stdout: adapted.stdout,
      streamExecution: execution,
      events: adapted.events,
      completeness: adapted.completeness,
      effects: adapted.effects,
    };
  }
  return unknownInterpretation(
    statement.source,
    state,
    execution,
    "unsupported_syntax",
  );
}

function unknownInterpretation(
  command: string,
  state: ShellState,
  execution: ShellExecution,
  reason: UnknownReason,
): Interpretation {
  return {
    state,
    stdout: { type: "unknown", reason },
    streamExecution: execution,
    events: [{
      kind: "unknown",
      command,
      reason,
      execution,
      certainty: "unknown",
    }],
    completeness: "unknown",
    effects: "unknown",
  };
}

export function conservativeShellAnalysis(
  command: string,
  reason: UnknownReason = "parse_error",
): ShellAnalysis {
  return {
    events: [{
      kind: "unknown",
      command,
      reason,
      execution: "always",
      certainty: "unknown",
    }],
    completeness: "unknown",
    effects: "unknown",
  };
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

function getBashParser(): TreeSitterParser | undefined {
  if (bashParser !== undefined) return bashParser ?? undefined;

  try {
    const Parser = nodeRequire("tree-sitter") as TreeSitterParserConstructor;
    const Bash = loadBashLanguage();
    const parser = new Parser();
    parser.setLanguage(Bash);
    bashParser = parser;
  } catch {
    bashParser = null;
  }

  return bashParser ?? undefined;
}

function loadBashLanguage(): unknown {
  return loadGrammar("tree-sitter-bash");
}

function parseStatement(
  node: TreeSitterNode,
  context: FrontendContext,
): ShellStatementSyntax {
  switch (node.type) {
    case "command":
      return parseCommand(node, context);
    case "variable_assignment":
      return parseAssignment(node, context);
    case "list":
      return parseAndOr(node, context);
    case "pipeline":
      return parsePipeline(node, context);
    case "subshell":
      return {
        kind: "subshell",
        ...sourceNode(node),
        body: parseStatementContainer(node, context, new Set(["(", ")", ";"])),
      };
    case "compound_statement":
      return {
        kind: "group",
        ...sourceNode(node),
        body: parseStatementContainer(node, context, new Set(["{", "}", ";"])),
      };
    case "redirected_statement":
      return parseRedirectedStatement(node, context);
    case "negated_command":
      return parseNegated(node, context);
    default:
      throw unsupported(node);
  }
}

function parseStatementContainer(
  node: TreeSitterNode,
  context: FrontendContext,
  allowedPunctuation: ReadonlySet<string>,
): ShellStatementSyntax[] {
  validateAnonymousChildren(node, allowedPunctuation);

  const statements: ShellStatementSyntax[] = [];
  for (const child of node.namedChildren) {
    if (child.type === "comment") continue;
    if (child.type === "variable_assignments") {
      for (const assignment of child.namedChildren) {
        if (assignment.type !== "variable_assignment") throw unsupported(assignment);
        statements.push(parseAssignment(assignment, context));
      }
      continue;
    }
    statements.push(parseStatement(child, context));
  }
  return statements;
}

function parseCommand(
  node: TreeSitterNode,
  context: FrontendContext,
): ShellCommandSyntax {
  const assignments: ShellAssignmentSyntax[] = [];
  const arguments_: ShellWordSyntax[] = [];
  const redirections: ShellRedirectionSyntax[] = [];
  let name: ShellWordSyntax | undefined;

  for (const child of node.namedChildren) {
    if (child.type === "variable_assignment") {
      assignments.push(parseAssignment(child, context));
      continue;
    }
    if (child.type === "command_name") {
      if (name) throw unsupported(child, "command has more than one name");
      const commandWord = onlyNamedChild(child);
      name = parseWord(commandWord, context);
      continue;
    }
    if (REDIRECTION_NODE_TYPES.has(child.type)) {
      redirections.push(parseRedirection(child, context));
      continue;
    }
    if (WORD_NODE_TYPES.has(child.type) || FORBIDDEN_WORD_NODE_TYPES.has(child.type)) {
      arguments_.push(parseWord(child, context));
      continue;
    }
    if (child.type === "comment") continue;
    throw unsupported(child);
  }

  if (!name && assignments.length === 0 && redirections.length === 0) {
    throw unsupported(node, "empty command");
  }

  return {
    kind: "command",
    ...sourceNode(node),
    assignments,
    name,
    arguments: arguments_,
    redirections,
  };
}

function parseAssignment(
  node: TreeSitterNode,
  context: FrontendContext,
): ShellAssignmentSyntax {
  const nameNode = node.childForFieldName("name")
    ?? node.namedChildren.find((child) => child.type === "variable_name");
  if (!nameNode || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(nameNode.text)) {
    throw unsupported(node, "unsupported assignment name");
  }

  const valueNode = node.childForFieldName("value")
    ?? node.namedChildren.find((child) => child !== nameNode);
  const operatorText = context.source.slice(nameNode.endIndex, valueNode?.startIndex ?? node.endIndex);

  return {
    kind: "assignment",
    ...sourceNode(node),
    name: nameNode.text,
    append: operatorText.includes("+="),
    value: valueNode ? parseWord(valueNode, context) : undefined,
  };
}

function parseAndOr(
  node: TreeSitterNode,
  context: FrontendContext,
): ShellAndOrSyntax {
  const operands = node.namedChildren.filter((child) => child.type !== "comment");
  const operators = node.children
    .filter((child) => !child.isNamed && (child.type === "&&" || child.type === "||"))
    .map((child) => child.type);

  if (operands.length !== 2 || operators.length !== 1) {
    throw unsupported(node, "unsupported conditional list");
  }

  return {
    kind: "and_or",
    ...sourceNode(node),
    operator: operators[0] as "&&" | "||",
    left: parseStatement(operands[0]!, context),
    right: parseStatement(operands[1]!, context),
  };
}

function parsePipeline(
  node: TreeSitterNode,
  context: FrontendContext,
): ShellStatementSyntax {
  const stages = node.namedChildren.filter((child) => child.type !== "comment");
  const operators = node.children
    .filter((child) => !child.isNamed && (child.type === "|" || child.type === "|&"))
    .map((child) => child.type as "|" | "|&");

  if (stages.length < 2 || operators.length !== stages.length - 1) {
    throw unsupported(node, "unsupported pipeline");
  }
  if (stages.length > context.limits.maxPipelineStages) {
    throw new ShellFrontendError(
      "analysis_limit",
      `pipeline has ${stages.length} stages; limit is ${context.limits.maxPipelineStages}`,
      node,
    );
  }

  const parsed: ShellPipelineSyntax = {
    kind: "pipeline",
    ...sourceNode(node),
    stages: stages.map((stage) => parseStatement(stage, context)),
    operators,
  };

  /*
   * tree-sitter-bash can also attach the trailing and/or list to the final
   * pipeline stage:
   *
   *   a | b | c && d
   *
   * Bash parses this as `(a | b | c) && d`, not `a | (b | c && d)`.
   */
  const last = parsed.stages[parsed.stages.length - 1];
  if (last?.kind === "and_or" && parsed.stages.length > 1) {
    const reassociated = prependPipelineToConditional(
      last,
      parsed.stages.slice(0, -1),
      parsed.operators,
      context,
    );
    return {
      ...reassociated,
      source: node.text,
      span: spanOf(node),
    };
  }

  /*
   * tree-sitter-bash attaches a redirection before `|` to an entire preceding
   * and/or list:
   *
   *   a && b 2>/dev/null | c
   *
   * `parseRedirectedStatement` has already moved the redirection back onto
   * `b`; Bash also parses the pipe tighter than `&&`, as
   * `a && (b 2>/dev/null | c)`. A Bash pipeline stage cannot be a bare
   * and/or list, so a leading one is always this parser artifact.
   */
  const first = parsed.stages[0];
  if (first?.kind !== "and_or") return parsed;

  const rightStart = first.right.span.start;
  const rightPipeline: ShellPipelineSyntax = {
    kind: "pipeline",
    source: context.source.slice(rightStart, node.endIndex),
    span: { start: rightStart, end: node.endIndex },
    stages: [first.right, ...parsed.stages.slice(1)],
    operators: parsed.operators,
  };
  return {
    ...first,
    source: node.text,
    span: spanOf(node),
    right: rightPipeline,
  };
}

function prependPipelineToConditional(
  conditional: ShellAndOrSyntax,
  prefixStages: ShellStatementSyntax[],
  prefixOperators: Array<"|" | "|&">,
  context: FrontendContext,
): ShellAndOrSyntax {
  const start = prefixStages[0]!.span.start;
  const left = conditional.left.kind === "and_or"
    ? prependPipelineToConditional(
      conditional.left,
      prefixStages,
      prefixOperators,
      context,
    )
    : prependPipelineStages(
      conditional.left,
      prefixStages,
      prefixOperators,
      context,
    );
  return {
    ...conditional,
    source: context.source.slice(start, conditional.span.end),
    span: { start, end: conditional.span.end },
    left,
  };
}

function prependPipelineStages(
  statement: ShellStatementSyntax,
  prefixStages: ShellStatementSyntax[],
  prefixOperators: Array<"|" | "|&">,
  context: FrontendContext,
): ShellPipelineSyntax {
  const start = prefixStages[0]!.span.start;
  const stages = statement.kind === "pipeline"
    ? [...prefixStages, ...statement.stages]
    : [...prefixStages, statement];
  const operators = statement.kind === "pipeline"
    ? [...prefixOperators, ...statement.operators]
    : prefixOperators;
  return {
    kind: "pipeline",
    source: context.source.slice(start, statement.span.end),
    span: { start, end: statement.span.end },
    stages,
    operators,
  };
}

function parseRedirectedStatement(
  node: TreeSitterNode,
  context: FrontendContext,
): ShellStatementSyntax {
  const bodyNode = node.childForFieldName("body")
    ?? node.namedChildren.find((child) => !REDIRECTION_NODE_TYPES.has(child.type));
  const redirections = node.namedChildren
    .filter((child) => REDIRECTION_NODE_TYPES.has(child.type))
    .map((child) => parseRedirection(child, context));

  if (redirections.length === 0) {
    throw unsupported(node, "redirected statement has no redirections");
  }

  const body = bodyNode ? parseStatement(bodyNode, context) : undefined;
  if (body?.kind === "and_or" || body?.kind === "pipeline") {
    // tree-sitter-bash attaches trailing redirections to a whole unbraced
    // list or pipeline (`a && b 2>/dev/null`, `a | b 2>/dev/null`). Bash
    // binds them to the last simple command; braces and parentheses parse
    // as group and subshell bodies and keep the outer redirection.
    return attachTrailingRedirections(body, redirections, node.endIndex, context);
  }
  return {
    kind: "redirected",
    ...sourceNode(node),
    body,
    redirections,
  };
}

function attachTrailingRedirections(
  statement: ShellStatementSyntax,
  redirections: ShellRedirectionSyntax[],
  end: number,
  context: FrontendContext,
): ShellStatementSyntax {
  const span = { start: statement.span.start, end };
  const source = context.source.slice(span.start, end);
  switch (statement.kind) {
    case "and_or":
      return {
        ...statement,
        source,
        span,
        right: attachTrailingRedirections(statement.right, redirections, end, context),
      };
    case "pipeline":
      return {
        ...statement,
        source,
        span,
        stages: [
          ...statement.stages.slice(0, -1),
          attachTrailingRedirections(statement.stages.at(-1)!, redirections, end, context),
        ],
      };
    case "negated":
      return {
        ...statement,
        source,
        span,
        body: attachTrailingRedirections(statement.body, redirections, end, context),
      };
    case "redirected":
      return {
        ...statement,
        source,
        span,
        redirections: [...statement.redirections, ...redirections],
      };
    default:
      return { kind: "redirected", source, span, body: statement, redirections };
  }
}

function parseNegated(
  node: TreeSitterNode,
  context: FrontendContext,
): ShellNegatedSyntax {
  const children = node.namedChildren.filter((child) => child.type !== "comment");
  if (children.length !== 1) throw unsupported(node, "unsupported negated command");
  return {
    kind: "negated",
    ...sourceNode(node),
    body: parseStatement(children[0]!, context),
  };
}

function parseRedirection(
  node: TreeSitterNode,
  context: FrontendContext,
): ShellRedirectionSyntax {
  if (node.type === "herestring_redirect") {
    const target = node.namedChildren.find((child) => child.type !== "file_descriptor");
    if (!target) throw unsupported(node, "here string has no value");
    return {
      kind: "redirection",
      ...sourceNode(node),
      redirectionKind: "here_string",
      operator: "<<<",
      fileDescriptor: redirectionFileDescriptor(node),
      target: parseWord(target, context),
    };
  }

  if (node.type === "heredoc_redirect") {
    const start = node.namedChildren.find((child) => child.type === "heredoc_start");
    const body = node.namedChildren.find((child) => child.type === "heredoc_body");
    if (!start) throw unsupported(node, "heredoc has no delimiter");
    const operator = anonymousOperator(node, new Set(["<<", "<<-"])) ?? "<<";
    return {
      kind: "redirection",
      ...sourceNode(node),
      redirectionKind: "heredoc",
      operator,
      fileDescriptor: redirectionFileDescriptor(node),
      target: parseWord(start, context),
      heredocBody: body?.text ?? "",
    };
  }

  if (node.type !== "file_redirect") throw unsupported(node);

  const operator = anonymousOperator(node, FILE_REDIRECTION_OPERATORS)
    ?? fileRedirectionOperatorFromSource(node.text);
  if (!operator) throw unsupported(node, "unsupported redirection operator");

  const descriptorNode = node.namedChildren.find((child) => child.type === "file_descriptor");
  const destination = node.childForFieldName("destination")
    ?? [...node.namedChildren].reverse().find((child) => child !== descriptorNode);
  if (!destination) throw unsupported(node, "redirection has no destination");

  return {
    kind: "redirection",
    ...sourceNode(node),
    redirectionKind: redirectionKind(operator),
    operator,
    fileDescriptor: redirectionFileDescriptor(node),
    target: parseWord(destination, context),
  };
}

function parseWord(
  node: TreeSitterNode,
  _context: FrontendContext,
): ShellWordSyntax {
  if (!WORD_NODE_TYPES.has(node.type) && !FORBIDDEN_WORD_NODE_TYPES.has(node.type)) {
    throw unsupported(node, "unsupported word syntax");
  }

  const forbidden = firstDescendantOfType(node, FORBIDDEN_WORD_NODE_TYPES);
  if (forbidden) throw unsupported(forbidden);

  return {
    kind: "word",
    ...sourceNode(node),
    form: node.type,
    parts: node.namedChildren.map(parseWordPart),
  };
}

function parseWordPart(node: TreeSitterNode): ShellWordPartSyntax {
  const forbidden = FORBIDDEN_WORD_NODE_TYPES.has(node.type);
  if (forbidden) throw unsupported(node);
  return {
    nodeType: node.type,
    ...sourceNode(node),
    children: node.namedChildren.map(parseWordPart),
  };
}

function validateAnonymousChildren(
  node: TreeSitterNode,
  allowed: ReadonlySet<string>,
): void {
  for (const child of node.children) {
    if (!child.isNamed && !allowed.has(child.type)) {
      throw unsupported(child, `unsupported ${JSON.stringify(child.type)} separator`);
    }
  }
}

function onlyNamedChild(node: TreeSitterNode): TreeSitterNode {
  const children = node.namedChildren.filter((child) => child.type !== "comment");
  if (children.length !== 1) throw unsupported(node, "expected one command-name word");
  return children[0]!;
}

function redirectionFileDescriptor(node: TreeSitterNode): number | undefined {
  const descriptor = node.namedChildren.find((child) => child.type === "file_descriptor");
  if (!descriptor || !/^\d+$/.test(descriptor.text)) return undefined;
  const value = Number.parseInt(descriptor.text, 10);
  return Number.isSafeInteger(value) ? value : undefined;
}

function anonymousOperator(
  node: TreeSitterNode,
  operators: ReadonlySet<string>,
): string | undefined {
  return node.children.find((child) => !child.isNamed && operators.has(child.type))?.type;
}

function fileRedirectionOperatorFromSource(source: string): string | undefined {
  return /^(?:\d+)?(&>>|&>|<>|>>|>\||<&|>&|<|>)/.exec(source)?.[1];
}

function redirectionKind(operator: string): RedirectionKind {
  switch (operator) {
    case "<":
      return "input";
    case ">":
    case ">|":
    case "&>":
      return "output";
    case ">>":
    case "&>>":
      return "append";
    case "<>":
      return "read_write";
    case "<&":
    case ">&":
      return "file_descriptor";
    default:
      return "unknown";
  }
}

function firstParseError(root: TreeSitterNode): TreeSitterNode | undefined {
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "ERROR" || node.isMissing) return node;
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      stack.push(node.children[index]!);
    }
  }
  return undefined;
}

function firstDescendantOfType(
  root: TreeSitterNode,
  types: ReadonlySet<string>,
): TreeSitterNode | undefined {
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (types.has(node.type)) return node;
    for (let index = node.namedChildren.length - 1; index >= 0; index -= 1) {
      stack.push(node.namedChildren[index]!);
    }
  }
  return undefined;
}

function countAstNodes(root: TreeSitterNode, limit: number): number {
  let count = 0;
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    count += 1;
    if (count > limit) return count;
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      stack.push(node.children[index]!);
    }
  }
  return count;
}

function sourceNode(node: TreeSitterNode): ShellSourceSyntax {
  return {
    source: node.text,
    span: spanOf(node),
  };
}

function spanOf(node: Pick<TreeSitterNode, "startIndex" | "endIndex">): ShellSourceSpan {
  return { start: node.startIndex, end: node.endIndex };
}

function unsupported(node: TreeSitterNode, detail?: string): ShellFrontendError {
  return new ShellFrontendError(
    "unsupported_syntax",
    detail ?? `unsupported ${node.type}`,
    node,
  );
}

function failure(
  command: string,
  reason: ShellParseFailure["reason"],
  detail: string,
  node?: ShellFrontendError["node"],
): ShellParseFailure {
  return {
    ok: false,
    reason,
    command,
    detail,
    ...(node ? { nodeType: node.type, span: spanOf(node) } : {}),
  };
}

function boundedLimit(value: number | undefined, fallback: number, minimum: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.trunc(value));
}
