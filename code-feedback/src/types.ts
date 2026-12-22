export const LSP_METHODS = [
  "server/status",
  "server/disable",
  "server/enable",
  "server/rustMode",
  "server/capabilities",
  "server/reload",
  "textDocument/diagnostic",
  "workspace/diagnostic",
  "textDocument/hover",
  "textDocument/definition",
  "textDocument/references",
  "textDocument/implementation",
  "textDocument/typeDefinition",
  "textDocument/documentSymbol",
  "workspace/symbol",
  "textDocument/codeAction",
  "textDocument/rename",
  "workspace/renameFile",
  "workspaceEdit/apply",
] as const;

export type LspMethod = (typeof LSP_METHODS)[number];

export const RUST_MODES = ["full", "native", "off"] as const;
export type RustMode = (typeof RUST_MODES)[number];

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type DiagnosticSeverity = "error" | "warning" | "information" | "hint";

export type RangeConfidence = "exact" | "expanded" | "approximate";

export type TouchedRangeSource =
  | "tool-diff"
  | "content-diff"
  | "whole-file"
  | "formatter-map";

export type TouchedRangeComputationSource = Exclude<TouchedRangeSource, "formatter-map">;

export type ToolDiffSkippedReason = "too-large" | "unparseable";

export type ToolDiffUsage =
  | {
      present: false;
      used: false;
    }
  | {
      present: true;
      used: true;
      bytes?: number;
      limitBytes?: number;
    }
  | {
      present: true;
      used: false;
      skippedReason: ToolDiffSkippedReason;
      bytes?: number;
      minBytes?: number;
      limitBytes?: number;
    };

export interface TouchedRangeComputation {
  source: TouchedRangeComputationSource;
  confidence: RangeConfidence;
  toolDiff: ToolDiffUsage;
}

export type DiagnosticLinkReason =
  | "overlap"
  | "related-information"
  | "new-on-touched-file"
  | "cascade-related"
  | "all-diagnostics";

export type TrackedToolName = "write" | "edit" | "apply_patch" | "lsp" | "bash";

export interface Position {
  line: number;      // 1-based externally
  character: number; // 1-based externally
}

export interface Range {
  start: Position;
  end: Position;
}

export interface TouchedRange {
  uri: string;
  filePath: string;
  startLine: number;
  endLine: number;
  source: TouchedRangeSource;
  confidence: RangeConfidence;
}

export interface RelatedLocation {
  uri: string;
  range: Range;
  message?: string;
}

export interface LspDiagnostic {
  uri: string;
  range: Range;
  severity: DiagnosticSeverity;
  message: string;
  source?: string;
  code?: string | number;
  relatedInformation?: RelatedLocation[];
  version?: number;
}

export interface DiagnosticSnapshot {
  takenAt: number;
  byUri: Map<string, LspDiagnostic[]>;
}

export interface DiagnosticRefreshResult {
  snapshot: DiagnosticSnapshot;
  fresh: boolean;
  timedOut: boolean;
  eventual?: boolean;
  requestedAt: number;
  completedAt: number;
}

export type WorkspaceDiagnosticFileOutcome = "fresh" | "eventual" | "timed-out" | "unavailable" | "skipped";

export interface WorkspaceDiagnosticFileResult {
  filePath: string;
  outcome: WorkspaceDiagnosticFileOutcome;
  diagnostics: number;
  reason?: string;
}

export interface WorkspaceDiagnosticScanSummary {
  targetPath: string;
  fileLimit: number;
  entryLimit: number;
  sourceByteLimit: number;
  sourceBytes: number;
  entriesVisited: number;
  selectedFiles: number;
  freshFiles: number;
  eventualFiles: number;
  eventualStateFiles: number;
  timedOutFiles: number;
  unavailableFiles: number;
  skippedFiles: number;
  diagnostics: number;
  workspacePullRequests: number;
  workspacePullFailures: number;
  workspacePullFiles: number;
  documentPullFiles: number;
  pushBatchFiles: number;
  ignoredDirectories: number;
  symlinksSkipped: number;
  boundaryEntriesSkipped: number;
  walkErrors: number;
  fileLimitReached: boolean;
  entryLimitReached: boolean;
  sourceByteLimitReached: boolean;
  deadlineReached: boolean;
  traversalComplete: boolean;
  complete: boolean;
  durationMs: number;
}

export interface WorkspaceDiagnosticScanResult {
  snapshot: DiagnosticSnapshot;
  summary: WorkspaceDiagnosticScanSummary;
  files: WorkspaceDiagnosticFileResult[];
}

export type LspClientState = "queued" | "starting" | "ready" | "stopped" | "failed";
export type LspDiagnosticOutcome = "fresh" | "eventual" | "timeout" | "cancelled" | "unavailable";

export type LspServerLogLevel = "info" | "warning" | "error";

export interface LspServerLog {
  level: LspServerLogLevel;
  message: string;
  at: number;
}

export interface LspClientStatus {
  id: string;
  role: "language" | "linter";
  root: string;
  command: string;
  args: string[];
  state: LspClientState;
  pid?: number;
  busy: boolean;
  lastActivityAt: number;
  startCount: number;
  restartCount: number;
  initializationCooldownCount: number;
  openDocuments: number;
  diagnosticFiles: number;
  lastDiagnosticsAt?: number;
  lastDiagnosticDurationMs?: number;
  lastDiagnosticOutcome?: LspDiagnosticOutcome;
  lastError?: string;
  initializationRetryAt?: number;
  lastServerLog?: LspServerLog;
  environment?: string;
}

export interface LspClientResourceStatus {
  idleTimeoutMs: number;
  maxActiveClients: number;
  initializationConcurrency: number;
  activeClients: number;
  initializingClients: number;
  queuedStarts: number;
  starts: number;
  restarts: number;
  evictions: number;
  idleEvictions: number;
  capacityEvictions: number;
  initializationCooldowns: number;
}

export interface LspUnavailableServer {
  id: string;
  command: string;
  filePath: string;
  reason: string;
}

export interface LspServerConfigurationSourceStatus {
  scope: "user" | "project";
  path: string;
  state: "loaded" | "missing" | "ignored-untrusted" | "invalid";
}

export interface LspServerConfigurationStatus {
  sources: LspServerConfigurationSourceStatus[];
  configuredServerIds: string[];
  errors: string[];
}

export interface LspServiceStatus {
  rustMode: RustMode;
  activeClients: number;
  clients: LspClientStatus[];
  unavailableServers: LspUnavailableServer[];
  serverConfiguration?: LspServerConfigurationStatus;
  clientResources?: LspClientResourceStatus;
  diagnosticRefreshes?: {
    concurrency: number;
    active: number;
    running: number;
    queued: number;
  };
}

export interface LinkedDiagnostic {
  diagnostic: LspDiagnostic;
  linkReason: DiagnosticLinkReason;
  touchedRange?: TouchedRange;
  isNewOrWorsened: boolean;
}

export interface DiagnosticFilterSummary {
  totalDiagnostics: number;
  linkedDiagnostics: number;
  shownDiagnostics: number;
  hiddenUnrelated: number;
  hiddenByLimit: number;
}

export interface DiagnosticFilterResult {
  linked: LinkedDiagnostic[];
  allLinked: LinkedDiagnostic[];
  summary: DiagnosticFilterSummary;
}

export interface WorkspaceDiagnosticDeltaSummary {
  totalNewOrWorsened: number;
  shownDiagnostics: number;
  hiddenByLimit: number;
}

export interface WorkspaceDiagnosticDelta {
  label: "possible workspace impact";
  diagnostics: LspDiagnostic[];
  summary: WorkspaceDiagnosticDeltaSummary;
}

export const CODE_FEEDBACK_DETAILS_KEY = "piCodeFeedback";

export const LSP_RESULT_SERVER_ID_KEY = "__piCodeFeedbackServerId";
export const LSP_RESULT_SERVER_SESSION_ID_KEY = "__piCodeFeedbackServerSessionId";
export const LSP_RESULT_CODE_ACTION_CAN_RESOLVE_KEY = "__piCodeFeedbackCanResolveCodeAction";

export interface CodeFeedbackToolDetails {
  version: 1;
  inlineText: string;
  edits: CodeFeedbackEditDetails[];
}

export interface CodeFeedbackEditDetails {
  id: string;
  toolName: TrackedToolName;
  filePath: string;
  displayPath: string;
  touchedRanges: TouchedRange[];
  rangeComputation?: TouchedRangeComputation;
  timing?: CodeFeedbackTiming;
  formatter?: FormatterSummary;
  diagnostics?: CodeFeedbackDiagnosticDetails;
  workspaceDelta?: WorkspaceDiagnosticDelta;
}

export interface CodeFeedbackTimingPhase {
  name: string;
  durationMs: number;
}

export interface CodeFeedbackTiming {
  totalMs: number;
  phases: CodeFeedbackTimingPhase[];
}

export interface CodeFeedbackDiagnosticDetails {
  label: "diagnostics" | "touched diagnostics";
  linked: LinkedDiagnostic[];
  summary: DiagnosticFilterSummary;
}

export interface PendingEdit {
  id: string;
  toolName: TrackedToolName;
  filePath: string;
  beforeContent: string | undefined;
  beforeFileExisted: boolean;
  beforeDiagnostics: DiagnosticSnapshot | undefined;
  turnIndex: number;
  writeIndex: number;
  startedAt: number;
  timing?: CodeFeedbackTiming;
  applyPatchOperationIndex?: number;
  originalPath?: string;
}

export interface CompletedEdit {
  id: string;
  toolName: TrackedToolName;
  filePath: string;
  beforeContent: string | undefined;
  afterAgentContent?: string | undefined;
  afterContent: string | undefined;
  touchedRanges: TouchedRange[];
  turnIndex: number;
  writeIndex: number;
  startedAt: number;
  completedAt: number;
  timing?: CodeFeedbackTiming;
  skippedReason?: string;
  rangeComputation?: TouchedRangeComputation;
  formatter?: FormatterSummary;
  diagnosticFilter?: DiagnosticFilterResult;
  workspaceDelta?: WorkspaceDiagnosticDelta;
  applyPatchOperationIndex?: number;
  originalPath?: string;
}

export interface DelayedDiagnosticFeedback {
  edit: Pick<CodeFeedbackEditDetails, "filePath" | "displayPath" | "diagnostics" | "workspaceDelta">;
  id: string;
  editId: string;
  filePath: string;
  mutationGeneration: number;
  /** Tracked-mutation counter when the check started: any later edit may change the findings. */
  workspaceGeneration: number;
  /** Run the check again against the current workspace. */
  recheck?: () => void;
  contentHash: string;
  validationContentHashes?: Array<{ filePath: string; contentHash: string }>;
  turnIndex: number;
  writeIndex: number;
  queuedAt: number;
  text: string;
}

export interface FormatterResult {
  formatterName?: string;
  command?: string;
  changed: boolean;
  finalContent: string;
  errors: string[];
  skippedReason?: string;
  durationMs?: number;
}

export interface FormatterSummary {
  formatterName?: string;
  command?: string;
  changed: boolean;
  errors: string[];
  skippedReason?: string;
  durationMs?: number;
}

export interface FormatterRunRecord extends FormatterSummary {
  filePath: string;
  at: number;
}

export interface FormatterCommandStatus {
  id: string;
  label: string;
  command: string;
  available: boolean;
  reason?: string;
}

export interface FormatServiceStatus {
  recentRuns: FormatterRunRecord[];
  commands: FormatterCommandStatus[];
}

export interface FeedbackConfig {
  enabled: boolean;
  strict: boolean;
  autoFormat: boolean;
  contextInjection: boolean;
  diagnostics: {
    inline: "touched" | "all" | "off";
    maxInline: number;
    inlineTimeoutMs: number;
    coldStartTimeoutMs: number;
    settleMs: number;
    timeoutMs: number;
    delayedTimeoutMs: number;
    includeCrossFileRelated: boolean;
  };
  lsp: {
    enabled: boolean;
    idleTimeoutMs: number;
    maxActiveClients: number;
    initializationConcurrency: number;
    diagnosticRefreshConcurrency: number;
  };
}

