/**
 * Static shell analysis is deliberately narrower than Bash execution.
 *
 * Exact events describe supported constructs. Dynamic or unsupported
 * constructs lower the enclosing analysis completeness instead of being
 * guessed from token-shaped strings.
 */

/** The shells that commands can be written for. */
export type Shell = "bash" | "fish" | "nu";

export type ShellCompleteness = "complete" | "partial" | "unknown";
export type ShellEffects = "read_only" | "side_effecting" | "unknown";
export type ShellExecution = "always" | "conditional";
export type ShellCertainty = "exact" | "partial" | "unknown";
export type KnownEventCertainty = Exclude<ShellCertainty, "unknown">;

/** One-based, inclusive source line coordinates. A null end means EOF. */
export type LineRange = [start: number, end: number | null];

/**
 * Original-file coordinates exposed by an operation.
 *
 * null means that numeric coordinates cannot be recovered statically. Fields
 * such as ReadEvent.coverage and ReadEvent.outputMapping retain what is known.
 */
export type ObservedLineRanges = LineRange[] | null;

export type ShellPathKind = "file" | "directory" | "unknown";
export type ReadCoverage = "all" | "subset" | "unknown";
export type OutputLineMapping = "preserved" | "destroyed" | "unknown";
export type ReadRole =
  | "content"
  | "search_patterns"
  | "script"
  | "redirection_input";

export type DynamicValueReason =
  | "parameter_expansion"
  | "command_substitution"
  | "process_substitution"
  | "word_splitting"
  | "glob"
  | "unsupported_expansion";

export interface DynamicShellValue {
  kind: "dynamic";
  expression: string;
  reason: DynamicValueReason;
}

/** Literal values stay strings so exact event payloads remain compact. */
export type ShellValue = string | DynamicShellValue;
export type ShellPath = ShellValue;

interface KnownShellEvent {
  execution: ShellExecution;
  certainty: KnownEventCertainty;
  /**
   * `cd` commands whose success this event's relative paths assume. Present
   * only when the event can run after a failed `cd`, as in `cd x; cat f`.
   */
  assumes?: string[];
  /** Set once the command has run, on the search that found nothing. */
  noMatches?: true;
}

// `query` on reads, searches and lists: the nu pipeline that reshaped the data
// before it was shown, such as `get version`.

export interface ReadEvent extends KnownShellEvent {
  kind: "read";
  path: ShellPath;
  observedRanges: ObservedLineRanges;
  coverage: ReadCoverage;
  outputMapping: OutputLineMapping;
  role?: ReadRole;
  query?: string;
}

export type SearchPatternSyntax = "regex" | "fixed";
export type SearchRegexDialect = "basic" | "extended" | "pcre2" | "rust";

export interface ArgumentSearchPattern {
  source: "argument";
  text: ShellValue;
  syntax: SearchPatternSyntax;
  dialect?: SearchRegexDialect;
}

export interface FileSearchPattern {
  source: "file";
  path: ShellPath;
  syntax: SearchPatternSyntax;
  dialect?: SearchRegexDialect;
}

export type SearchPattern = ArgumentSearchPattern | FileSearchPattern;

export interface SearchScope {
  path: ShellPath;
  pathKind: ShellPathKind;
  observedRanges: ObservedLineRanges;
}

export interface SearchFilters {
  includeGlobs?: string[];
  excludeGlobs?: string[];
  fileTypes?: string[];
  excludeFileTypes?: string[];
  maxDepth?: number;
  hidden?: boolean;
  binary?: "include" | "exclude" | "default";
}

export interface SearchContext {
  before: number;
  after: number;
}

/** Selection in search-result coordinates, never source-file coordinates. */
export type ResultRecordSelection =
  | { kind: "first"; count: number }
  | { kind: "last"; count: number }
  | { kind: "range"; start: number; end: number | null };

export interface SearchDescription {
  tool: string;
  patterns: SearchPattern[];
  scope: SearchScope[];
  /** Non-filesystem input searched through stdin. Filesystem search is the default. */
  domain?: "environment";
  filters?: SearchFilters;
  context?: SearchContext;
  /** Search tools apply this limit independently to each searched file. */
  maxResultsPerFile?: number;
}

export interface SearchEvent extends KnownShellEvent, SearchDescription {
  kind: "search";
  resultRecords?: ResultRecordSelection;
  query?: string;
}

export interface ListFilters {
  includeGlobs?: string[];
  excludeGlobs?: string[];
  /** Conjunctive `find -not -path …` exclusions. */
  excludePathPatterns?: string[];
  /** `find -path … -prune` patterns whose matching subtrees are not visited. */
  prunedPathPatterns?: string[];
  namePatterns?: ListNamePattern[];
  /** How multiple name patterns combine. The default is command-specific conjunction. */
  namePatternMode?: "any";
  extensions?: string[];
  fileTypes?: string[];
  excludeFileTypes?: string[];
  entryTypes?: ListEntryType[];
  minDepth?: number;
  maxDepth?: number;
  hidden?: boolean;
  oneFileSystem?: boolean;
}

export type ListNamePatternSyntax = "glob" | "regex" | "fixed";
export type ListNamePatternTarget = "name" | "path";
export type ListEntryType =
  | "file"
  | "directory"
  | "symlink"
  | "executable"
  | "empty"
  | "socket"
  | "pipe";

export interface ListNamePattern {
  text: string;
  syntax: ListNamePatternSyntax;
  target?: ListNamePatternTarget;
  caseSensitive?: boolean;
}

export interface ListEvent extends KnownShellEvent {
  kind: "list";
  tool: string;
  scope: SearchScope[];
  filters?: ListFilters;
  resultRecords?: ResultRecordSelection;
  query?: string;
}

/**
 * Literal output used as a visual boundary between adjacent shell actions.
 *
 * The analyzer only emits this for narrow, statically decoded print forms.
 */
export interface PrintEvent extends KnownShellEvent {
  kind: "print";
  text: string;
}

/** Access to the current process environment through a bare `env` command. */
export interface EnvironmentEvent extends KnownShellEvent {
  kind: "environment";
}

export type UnknownReason =
  | "parse_error"
  | "analysis_limit"
  | "unsupported_syntax"
  | "unsupported_command"
  | "unsupported_option"
  | "dynamic_word"
  | "ambiguous_semantics";

export interface UnknownEvent {
  kind: "unknown";
  command: string;
  reason: UnknownReason;
  possiblePaths?: ShellPath[];
  execution: ShellExecution;
  certainty: "unknown";
}

export type ShellEvent =
  | ReadEvent
  | SearchEvent
  | ListEvent
  | PrintEvent
  | EnvironmentEvent
  | UnknownEvent;

export interface ShellActionFlowNode {
  kind: "action";
  event: ShellEvent;
}

export interface ShellAndOrFlowNode {
  kind: "and_or";
  operator: "&&" | "||";
  /** Exact source of the command or compound statement whose status controls the right branch. */
  leftCommand: string;
  /** Whether the visible left-side action directly supplies the tested status. */
  leftStatus: "action" | "expression";
  left: ShellControlFlowNode[];
  right: ShellControlFlowNode[];
}

export type ShellControlFlowNode = ShellActionFlowNode | ShellAndOrFlowNode;

export interface ShellAnalysis {
  events: ShellEvent[];
  completeness: ShellCompleteness;
  effects: ShellEffects;
  /**
   * Present when `&&` or `||` makes the flat event list insufficient to show
   * which exit status controls an action.
   */
  controlFlow?: ShellControlFlowNode[];
  /**
   * Present with `controlFlow` when exit status 0 proves that every action
   * ran: the script's status-determining statement is a pure `&&` chain and
   * nothing before it is conditional.
   */
  successRunsAll?: true;
  /**
   * Present when exit status 1, without an error message in the output, means
   * that a search found nothing. "last": it was the last one, and an `&&`
   * chain ran up to it. "some": it may have been any of them.
   */
  emptySearchStatus?: "last" | "some";
}

/**
 * Line selection retained while a pipeline still has source provenance.
 * Symbolic tail selections become numeric ranges only if a later stage can
 * prove the source line count.
 */
export type StreamLineSelection =
  | { kind: "all" }
  | { kind: "ranges"; ranges: LineRange[] }
  | { kind: "last"; count: number }
  | { kind: "dynamic"; expression?: string };

export interface FileLineSource {
  path: ShellPath;
  pathKind: "file";
  lines: StreamLineSelection;
  outputMapping: OutputLineMapping;
  role?: ReadRole;
  query?: string;
}

export interface FileLinesStream {
  type: "file_lines";
  sources: FileLineSource[];
}

export interface SearchResultsStream {
  type: "search_results";
  search: SearchDescription;
  resultRecords?: ResultRecordSelection;
  query?: string;
}

export interface FilePathsStream {
  type: "file_paths";
  tool: string;
  scope: SearchScope[];
  filters?: ListFilters;
  resultRecords?: ResultRecordSelection;
  query?: string;
  /**
   * True only when each newline-delimited output record is exactly one path.
   * Formatted and NUL-delimited listings must not be treated as path filters.
   */
  pathRecords?: boolean;
}

export interface DerivedStream {
  type: "derived";
  sources: FileLineSource[];
  outputMapping: "destroyed" | "unknown";
}

export interface LiteralStream {
  type: "literal";
  value?: ShellValue;
}

export interface EmptyStream {
  type: "empty";
}

export interface EnvironmentStream {
  type: "environment";
}

export interface UnknownStream {
  type: "unknown";
  reason: UnknownReason;
}

export type AbstractShellStream =
  | FileLinesStream
  | SearchResultsStream
  | FilePathsStream
  | DerivedStream
  | LiteralStream
  | EmptyStream
  | EnvironmentStream
  | UnknownStream;

export interface ShellState {
  cwd: string;
  variables: Record<string, ShellValue>;
  /** Earlier `cd` commands that `cwd` assumes succeeded. */
  cdAssumptions?: CdAssumption[];
  /** nu: a failed command ends the script, so what follows a `cd` assumes nothing. */
  stopsOnFailure?: true;
}

export interface CdAssumption {
  id: number;
  command: string;
}

export type ShellWordExpansionContext =
  | "argument"
  | "assignment"
  | "redirection"
  | "heredoc_delimiter";

/**
 * One mutable counter is shared by every expansion in an analysis. Expansion
 * functions do not mutate shell state, but they consume this explicit budget.
 */
export interface ShellExpansionBudget {
  maxExpandedWords: number;
  expandedWords: number;
}

export interface ShellExpansionFailure {
  ok: false;
  reason: "analysis_limit";
  detail: string;
}

export interface ShellExpansionSuccess<T> {
  ok: true;
  value: T;
}

export type ShellExpansionResult<T> =
  | ShellExpansionSuccess<T>
  | ShellExpansionFailure;

/**
 * A word whose quotes and escapes the fish or nu frontend has already read. Its
 * variables are single values: neither shell splits or globs them.
 */
export type DecodedWord =
  | { pieces: Array<string | { variable: string }> }
  | { dynamic: DynamicValueReason };

export interface ShellWordExpansion {
  values: ShellValue[];
}

export type RedirectionKind =
  | "input"
  | "output"
  | "append"
  | "read_write"
  | "heredoc"
  | "here_string"
  | "file_descriptor"
  | "process_substitution"
  | "unknown";

export interface ShellRedirection {
  kind: RedirectionKind;
  operator?: string;
  fileDescriptor?: number;
  target?: ShellValue;
  heredocBody?: string;
}

export interface ExpandedShellCommand {
  argv: ShellValue[];
  redirections: ShellRedirection[];
  /**
   * Variables assigned before the command. Argument and redirection expansion
   * still uses the caller state, matching Bash expansion order.
   */
  commandState: ShellState;
}

export interface ResolvedCdState {
  ok: true;
  state: ShellState;
  target: string;
}

export interface UnresolvedCdState {
  ok: false;
  reason: Extract<
    UnknownReason,
    "dynamic_word" | "unsupported_option" | "ambiguous_semantics"
  >;
  detail: string;
}

export type ShellCdResolution = ResolvedCdState | UnresolvedCdState;

export interface CommandAdapterInput {
  command: string;
  argv: ShellValue[];
  redirections: ShellRedirection[];
  stdin: AbstractShellStream;
  state: ShellState;
  execution: ShellExecution;
  /** Literal print commands are only summarized outside pipelines. */
  pipelineStage: boolean;
}

export interface CommandAdapterResult {
  stdout: AbstractShellStream;
  events: ShellEvent[];
  completeness: ShellCompleteness;
  effects: ShellEffects;
}

export interface ShellAnalysisLimits {
  maxCommandChars: number;
  maxAstNodes: number;
  maxPipelineStages: number;
  maxExpandedWords: number;
  maxEvents: number;
}

export interface ShellAnalysisOptions {
  /** Default bash. */
  shell?: Shell;
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  limits?: Partial<ShellAnalysisLimits>;
}
