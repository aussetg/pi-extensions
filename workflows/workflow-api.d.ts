/** Public authoring contract for workflow runtime `.flow.ts` modules. */
declare module "pi/workflows" {
  export type JsonPrimitive = null | boolean | number | string;
  export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };
  export type JsonObject = { readonly [key: string]: JsonValue };

  const schemaValue: unique symbol;
  const optionalValue: unique symbol;
  const opaqueValue: unique symbol;
  const taskValue: unique symbol;

  export interface Schema<T> {
    readonly [schemaValue]: T;
  }

  export interface OptionalSchema<T> extends Schema<T | undefined> {
    readonly [optionalValue]: true;
  }

  export type Infer<S extends Schema<unknown>> = S extends Schema<infer T> ? T : never;

  type Properties = Readonly<Record<string, Schema<unknown>>>;
  type OptionalKeys<P extends Properties> = {
    [K in keyof P]-?: P[K] extends OptionalSchema<unknown> ? K : never;
  }[keyof P];
  type RequiredKeys<P extends Properties> = Exclude<keyof P, OptionalKeys<P>>;
  type ObjectType<P extends Properties> = {
    readonly [K in RequiredKeys<P>]: Infer<P[K]>;
  } & {
    readonly [K in OptionalKeys<P>]?: Exclude<Infer<P[K]>, undefined>;
  };

  export interface StringOptions {
    minLength?: number;
    maxLength?: number;
    pattern?: string;
    format?: string;
  }

  export interface NumberOptions {
    minimum?: number;
    maximum?: number;
    exclusiveMinimum?: number;
    exclusiveMaximum?: number;
  }

  export interface ArrayOptions {
    minItems?: number;
    maxItems?: number;
    uniqueItems?: boolean;
  }

  export type MeasurementProfileSelector = string & {
    readonly [opaqueValue]: "measurement-profile-selector";
  };

  export const schema: {
    string(options?: StringOptions): Schema<string>;
    number(options?: NumberOptions): Schema<number>;
    integer(options?: NumberOptions): Schema<number>;
    boolean(): Schema<boolean>;
    literal<const T extends JsonPrimitive>(value: T): Schema<T>;
    enum<const T extends readonly string[]>(values: T): Schema<T[number]>;
    nullable<S extends Schema<unknown>>(value: S): Schema<Infer<S> | null>;
    optional<S extends Schema<unknown>>(value: S): OptionalSchema<Infer<S>>;
    array<S extends Schema<unknown>>(items: S, options?: ArrayOptions): Schema<ReadonlyArray<Infer<S>>>;
    object<const P extends Properties>(properties: P): Schema<ObjectType<P>>;
    union<const S extends readonly Schema<unknown>[]>(members: S): Schema<Infer<S[number]>>;
    record<S extends Schema<unknown>>(values: S): Schema<Record<string, Infer<S>>>;
    id(): Schema<string>;
    safePath(): Schema<string>;
    json(): Schema<JsonValue>;
    measurementProfile(): Schema<MeasurementProfileSelector>;
    raw<T extends JsonValue = JsonValue>(schema: Readonly<Record<string, JsonValue>>): Schema<T>;
  };

  export type ProfileSelector = `${"builtin" | "user" | "project"}:${string}`;
  export type WorkspaceAccess = "read" | "write";

  interface TaskDescriptor {
    readonly [taskValue]: unknown;
  }

  export interface AgentTask<Output extends JsonObject> extends TaskDescriptor {
    readonly [taskValue]: {
      readonly kind: "agent";
      readonly output: Output;
      readonly access: WorkspaceAccess;
    };
  }

  export function agent<S extends Schema<JsonObject>>(definition: {
    profile: ProfileSelector;
    output: S;
    access?: WorkspaceAccess;
    network?: "none" | "research";
    instructions?: string;
    title?: string;
  }): AgentTask<Infer<S>>;

  export type CommandMode = "summary" | "text" | "json";
  export type CommandEffect = "read-only" | "temporary";

  export interface CommandTask<
    Mode extends CommandMode,
    Effect extends CommandEffect,
  > extends TaskDescriptor {
    readonly [taskValue]: {
      readonly kind: "command";
      readonly mode: Mode;
      readonly effect: Effect;
    };
  }

  export function command<
    M extends CommandMode = "summary",
    E extends CommandEffect = "read-only",
  >(definition: {
    profile: ProfileSelector;
    output?: M;
    effect?: E;
    allowFailure?: boolean;
    title?: string;
  }): CommandTask<M, E>;

  export type AgentResult<Output extends JsonObject> = Readonly<{
    output: Output;
  }>;

  export interface CommandSummary extends JsonObject {
    ok: boolean;
    exitCode: number;
    durationMs: number;
  }

  export type CommandOutput<M extends CommandMode> =
    M extends "text" ? string
      : M extends "json" ? JsonValue
        : CommandSummary;

  export interface CommandResult<M extends CommandMode> {
    readonly ok: boolean;
    readonly exitCode: number;
    readonly durationMs: number;
    readonly output: CommandOutput<M>;
    readonly stderrPreview?: string;
  }

  export interface LaunchSnapshot {
    readonly [opaqueValue]: "launch-snapshot";
  }

  export type ProposalMetricRepresentation =
    | { readonly kind: "number"; readonly unit?: string }
    | { readonly kind: "percent" }
    | {
        readonly kind: "duration";
        readonly unit: "ns" | "µs" | "ms" | "s" | "min" | "h";
      }
    | { readonly kind: "bytes" };

  export interface ProposalMetricDefinition extends JsonObject {
    readonly output: string;
    readonly title: string;
    readonly role: "primary" | "guardrail" | "observe";
    readonly direction: "minimize" | "maximize";
    readonly representation: ProposalMetricRepresentation;
    readonly aggregation: "median" | "mean" | "min" | "max";
    readonly sampling: {
      readonly warmups: number;
      readonly samples: number;
    };
    readonly target?: {
      readonly kind: "value" | "relativeGain" | "absoluteGain";
      readonly value: number;
    };
    readonly improvement?: {
      readonly minimumAbsolute?: number;
      readonly minimumRelative?: number;
    };
    readonly guardrail?: {
      readonly reference: "baseline" | "best";
      readonly maximumAbsoluteRegression?: number;
      readonly maximumRelativeRegression?: number;
    };
  }

  export interface ProposalMeasurement extends JsonObject {
    readonly format: "pi-workflow-proposal-measurement";
    readonly measurementId: string;
    readonly metricDefinitions: readonly ProposalMetricDefinition[];
    readonly observations: JsonObject;
    readonly evaluation: {
      readonly baseline: boolean;
      readonly acceptable: boolean;
      readonly targetReached: boolean;
      readonly scopeValid: boolean;
      readonly summary: string;
      readonly violations: readonly string[];
    };
  }

  export interface ProposalExperimentReport extends JsonObject {
    readonly hypothesis?: string;
    readonly intervention?: string;
    readonly conclusion: string;
  }

  export interface ProposalExperiment extends JsonObject {
    readonly format: "pi-workflow-proposal-experiment";
    readonly experimentId: string;
    readonly measurementId: string;
    readonly disposition: "accepted" | "rejected";
    readonly report: ProposalExperimentReport;
    readonly finalStateHash: string;
    readonly restorationReceiptHash?: string;
    readonly receiptHash: string;
  }

  export interface BranchError {
    kind: "agent" | "command" | "output" | "control" | "infrastructure";
    summary: string;
  }

  export type Result<T, E> =
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: E };

  export interface UnrollItem {
    readonly key: string;
    readonly label: string;
  }

  export interface Flow {
    readonly snapshot: LaunchSnapshot;

    agent<T extends JsonObject>(
      task: AgentTask<T>,
      invocation: {
        prompt: string;
        title?: string;
      },
    ): Promise<AgentResult<T>>;

    command<M extends CommandMode>(
      task: CommandTask<M, "read-only" | "temporary">,
      invocation?: { args?: Readonly<Record<string, string | number | boolean>>; title?: string },
    ): Promise<CommandResult<M>>;

    parallel<const B extends Readonly<Record<string, () => Promise<unknown>>>>(
      branches: B,
      options?: {
        title?: string;
        concurrency?: number;
        errors?: "fail-fast";
      },
    ): Promise<{ [K in keyof B]: Awaited<ReturnType<B[K]>> }>;

    parallel<const B extends Readonly<Record<string, () => Promise<unknown>>>>(
      branches: B,
      options: {
        title?: string;
        concurrency?: number;
        errors: "collect";
      },
    ): Promise<{ [K in keyof B]: Result<Awaited<ReturnType<B[K]>>, BranchError> }>;

    map<Item, Output>(
      items: readonly Item[],
      body: (item: Item, index: number) => Promise<Output>,
      options: {
        key: (item: Item, index: number) => string;
        title?: string;
        concurrency?: number;
        errors?: "fail-fast";
      },
    ): Promise<Output[]>;

    map<Item, Output>(
      items: readonly Item[],
      body: (item: Item, index: number) => Promise<Output>,
      options: {
        key: (item: Item, index: number) => string;
        title?: string;
        concurrency?: number;
        errors: "collect";
      },
    ): Promise<Array<Result<Output, BranchError>>>;

    unroll<Output>(
      items: readonly UnrollItem[],
      body: () => Promise<Output>,
      options?: { title?: string },
    ): Promise<Output>;

    item<Output>(
      key: string,
      body: () => Promise<Output>,
    ): Promise<Output>;

    ask<S extends Schema<JsonValue>>(request: {
      prompt: string;
      response: S;
      title?: string;
    }): Promise<Infer<S>>;

    measureProposal(
      profile: ProfileSelector | MeasurementProfileSelector,
      metrics: JsonObject,
      sampling: JsonObject,
      writePaths: readonly string[],
    ): Promise<ProposalMeasurement>;

    settleExperiment(request: {
      measurement: ProposalMeasurement;
      disposition: "accepted" | "rejected";
      report: ProposalExperimentReport;
    }): Promise<ProposalExperiment>;

  }

  export interface WorkflowDefinition<Input extends JsonObject, Output extends JsonValue> {
    readonly description: string;
    readonly title?: string;
    readonly input: Schema<Input>;
    readonly output: Schema<Output>;
    readonly concurrency?: number;
    readonly run: (flow: Flow, input: Readonly<Input>) => Promise<Output>;
  }

  export function workflow<
    I extends Schema<JsonObject>,
    O extends Schema<JsonValue>,
  >(definition: {
    description: string;
    title?: string;
    input: I;
    output: O;
    concurrency?: number;
    run(flow: Flow, input: Readonly<Infer<I>>): Promise<NoInfer<Infer<O>>>;
  }): WorkflowDefinition<Infer<I>, Infer<O>>;
}
