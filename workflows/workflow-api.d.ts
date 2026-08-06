/** Public authoring contract for workflow runtime `.flow.ts` modules. */
declare module "pi/workflows" {
  export type JsonPrimitive = null | boolean | number | string;
  export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };
  export type JsonObject = { readonly [key: string]: JsonValue };

  const schemaValue: unique symbol;
  const optionalValue: unique symbol;
  const opaqueValue: unique symbol;
  const attachableValue: unique symbol;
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
  export type WorkspaceClass = "snapshot" | "proposal";

  interface TaskDescriptor {
    readonly [taskValue]: unknown;
  }

  export interface AgentTask<
    Output extends JsonObject,
    Workspace extends WorkspaceClass,
  > extends TaskDescriptor {
    readonly [taskValue]: {
      readonly kind: "agent";
      readonly output: Output;
      readonly workspace: Workspace;
    };
  }

  export function agent<
    S extends Schema<JsonObject>,
    W extends WorkspaceClass = "snapshot",
  >(definition: {
    profile: ProfileSelector;
    output: S;
    workspace?: W;
    network?: "none" | "research";
    instructions?: string;
    title?: string;
  }): AgentTask<Infer<S>, W>;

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

  export interface Artifact<T extends JsonValue = JsonValue> {
    readonly [opaqueValue]: "artifact";
    readonly [attachableValue]: true;
  }

  interface AttachableProduct {
    readonly [attachableValue]: true;
  }

  export type AgentResult<
    Output extends JsonObject,
    Workspace extends WorkspaceClass,
  > = Readonly<{
    output: Output;
    artifact: Artifact<Output>;
    published: readonly Artifact[];
  }> & AttachableProduct;

  export interface CommandSummary extends JsonObject {
    ok: boolean;
    exitCode: number;
    durationMs: number;
  }

  export type CommandOutput<M extends CommandMode> =
    M extends "text" ? string
      : M extends "json" ? JsonValue
        : CommandSummary;

  export interface CommandResult<M extends CommandMode> extends AttachableProduct {
    readonly ok: boolean;
    readonly exitCode: number;
    readonly durationMs: number;
    readonly output: CommandOutput<M>;
    readonly artifact: Artifact;
    readonly stderrPreview?: string;
  }

  export type ArtifactInput =
    | Artifact
    | AttachableProduct
    | readonly ArtifactInput[]
    | { readonly [name: string]: ArtifactInput };

  export interface LaunchSnapshot {
    readonly [opaqueValue]: "launch-snapshot";
  }

  export interface ProposalMeasurement extends JsonObject {
    format: "pi-workflow-proposal-measurement";
    measurementId: string;
    observations: JsonObject;
    evaluation: {
      baseline: boolean;
      acceptable: boolean;
      targetReached: boolean;
      scopeValid: boolean;
      summary: string;
      violations: string[];
    };
  }

  export interface ProposalExperiment extends JsonObject {
    format: "pi-workflow-proposal-experiment";
    experimentId: string;
    measurementId: string;
    disposition: "accepted" | "rejected";
    learned: string;
    stateHash: string;
    receiptHash: string;
  }

  export interface BranchError {
    kind: "agent" | "command" | "output" | "control" | "infrastructure";
    summary: string;
    evidence: Artifact[];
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
      task: AgentTask<T, "snapshot">,
      invocation: {
        prompt: string;
        artifacts?: Readonly<Record<string, ArtifactInput>>;
        title?: string;
      },
    ): Promise<AgentResult<T, "snapshot">>;

    agent<T extends JsonObject>(
      task: AgentTask<T, "proposal">,
      invocation: {
        prompt: string;
        artifacts?: Readonly<Record<string, ArtifactInput>>;
        title?: string;
      },
    ): Promise<AgentResult<T, "proposal">>;

    command<M extends CommandMode>(
      task: CommandTask<M, "read-only" | "temporary">,
      invocation?: { args?: Readonly<Record<string, string | number | boolean>>; title?: string },
    ): Promise<CommandResult<M>>;

    parallel<const B extends Readonly<Record<string, () => Promise<unknown>>>>(
      branches: B,
      options?: { concurrency?: number; errors?: "fail-fast" },
    ): Promise<{ [K in keyof B]: Awaited<ReturnType<B[K]>> }>;

    parallel<const B extends Readonly<Record<string, () => Promise<unknown>>>>(
      branches: B,
      options: { concurrency?: number; errors: "collect" },
    ): Promise<{ [K in keyof B]: Result<Awaited<ReturnType<B[K]>>, BranchError> }>;

    map<Item, Output>(
      items: readonly Item[],
      body: (item: Item, index: number) => Promise<Output>,
      options: {
        key: (item: Item, index: number) => string;
        concurrency?: number;
        errors?: "fail-fast";
      },
    ): Promise<Output[]>;

    map<Item, Output>(
      items: readonly Item[],
      body: (item: Item, index: number) => Promise<Output>,
      options: {
        key: (item: Item, index: number) => string;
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
      learned: string;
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
