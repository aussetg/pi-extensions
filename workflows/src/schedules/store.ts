import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { workflowScheduleRoot } from "../persistence/paths.js";
import { assertIsoDate } from "../persistence/run-database-codec.js";
import { readBoundedTextFile } from "../persistence/safe-paths.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import { withFileLock } from "../utils/file-lock.js";
import type { WorkflowLaunchTemplate } from "../runtime/workflow-launch-template.js";
import {
  assertWorkflowScheduleId,
  normalizeWorkflowScheduleDefinition,
} from "./contracts.js";
import {
  WorkflowScheduleDatabase,
  WorkflowScheduleDatabaseReader,
  WORKFLOW_SCHEDULE_MAXIMUM_DEFINITION_REVISIONS,
  type WorkflowScheduleDefinitionRecord,
} from "./database.js";
import {
  readWorkflowScheduleDeletionIntent,
  workflowScheduleDeletionIntentPath,
  type WorkflowScheduleDeletionIntent,
} from "./deletion-intent.js";
import {
  readWorkflowScheduleLaunchTemplate,
  workflowScheduleLaunchTemplateBinding,
  writeWorkflowScheduleLaunchTemplate,
} from "./template-store.js";
import { workflowScheduleErrorMessage } from "./errors.js";
import {
  normalizeWorkflowScheduleUnitProjectionIntent,
  readWorkflowScheduleUnitProjectionIntent,
  writeWorkflowScheduleUnitProjectionIntent,
} from "./unit-projection-intent.js";
import type {
  WorkflowScheduleDefinition,
  WorkflowScheduleId,
  WorkflowScheduleOccurrence,
  WorkflowScheduleState,
  WorkflowScheduleUnitProjectionIntent,
} from "./types.js";

const SCHEDULE_DIRECTORY = /^schedule_[a-f0-9]{32}$/u;
const DEFINITION_DIRECTORY = /^[a-f0-9]{64}$/u;
const DEFINITION_BYTES = 512 * 1024;
const MARKER_BYTES = 64 * 1024;

export interface WorkflowSchedulePaths {
  root: string;
  database: string;
  definitions: string;
  pendingDefinition: string;
  pendingUnitProjection: string;
  pendingDeletion: string;
}

export interface StoredWorkflowSchedule {
  paths: WorkflowSchedulePaths;
  state: WorkflowScheduleState;
  definition: WorkflowScheduleDefinition;
  template: WorkflowLaunchTemplate;
  definitions: readonly WorkflowScheduleDefinitionRecord[];
  pendingUnitProjection?: WorkflowScheduleUnitProjectionIntent;
  pendingDeletion?: WorkflowScheduleDeletionIntent;
}

export interface WorkflowScheduleCatalogEntry {
  scheduleId: WorkflowScheduleId;
  paths: WorkflowSchedulePaths;
  state?: WorkflowScheduleState;
  definition?: WorkflowScheduleDefinition;
  error?: string;
}

export type WorkflowScheduleStoreFaultPoint =
  | "create-after-revision"
  | "create-after-database"
  | "replace-after-marker"
  | "replace-after-revision"
  | "replace-after-database"
  | "transition-after-database";

export interface WorkflowScheduleStoreOptions {
  root?: string;
  fault?: (point: WorkflowScheduleStoreFaultPoint) => void | Promise<void>;
}

export interface CreateStoredWorkflowScheduleInput {
  definition: WorkflowScheduleDefinition;
  template: WorkflowLaunchTemplate;
  initialStatus?: "enabled" | "paused";
  initialUnitProjection?: WorkflowScheduleUnitProjectionIntent;
}

export interface InspectStoredWorkflowScheduleOptions {
  allowPendingUnitProjection?: boolean;
  allowPendingDeletion?: boolean;
}

export type ListStoredWorkflowScheduleOptions =
  InspectStoredWorkflowScheduleOptions;

export interface ReplaceStoredWorkflowScheduleDefinitionInput {
  action?: "replace" | "renew";
  expectedStateRevision: number;
  expectedDefinitionHash: string;
  definition: WorkflowScheduleDefinition;
  template: WorkflowLaunchTemplate;
  at: string;
}

export interface TransitionStoredWorkflowScheduleStateInput {
  scheduleId: WorkflowScheduleId;
  expectedStateRevision: number;
  expectedDefinitionHash: string;
  status: "enabled" | "paused";
  at: string;
}

interface PendingDefinitionBody {
  action: "replace" | "renew";
  scheduleId: WorkflowScheduleId;
  expectedStateRevision: number;
  previousDefinitionHash: string;
  replacementDefinitionHash: string;
  templateHash: string;
  registeredAt: string;
}

interface PendingDefinition extends PendingDefinitionBody {
  markerHash: string;
}

export class WorkflowScheduleStore {
  readonly root: string;
  private readonly fault?: WorkflowScheduleStoreOptions["fault"];

  constructor(options: WorkflowScheduleStoreOptions = {}) {
    this.root = path.resolve(options.root ?? workflowScheduleRoot());
    this.fault = options.fault;
  }

  async ensureRoot(): Promise<void> {
    await fs.promises.mkdir(this.root, { recursive: true, mode: 0o700 });
    await assertDirectory(this.root, "Workflow schedule root");
    await fs.promises.chmod(this.root, 0o700);
  }

  async create(
    input: CreateStoredWorkflowScheduleInput,
  ): Promise<StoredWorkflowSchedule> {
    const definition = normalizeWorkflowScheduleDefinition(input.definition);
    assertTemplateBinding(definition, input.template);
    const initialStatus = input.initialStatus ?? "paused";
    if (initialStatus !== "enabled" && initialStatus !== "paused") {
      throw new TypeError("A stored workflow schedule must start enabled or paused");
    }
    const initialUnitProjection = input.initialUnitProjection
      ? normalizeWorkflowScheduleUnitProjectionIntent(
          input.initialUnitProjection,
        )
      : undefined;
    if (initialUnitProjection
      && (initialUnitProjection.scheduleId !== definition.scheduleId
        || initialUnitProjection.definitionHash
          !== definition.definitionHash
        || initialUnitProjection.stateRevision !== 1
        || initialUnitProjection.stateStatus !== initialStatus
        || initialUnitProjection.registeredAt !== definition.createdAt)) {
      throw new Error(
        "Initial workflow schedule unit projection differs from its schedule",
      );
    }
    await this.ensureRoot();
    const paths = workflowSchedulePaths(this.root, definition.scheduleId);
    if (await pathExists(paths.pendingDeletion)
      || await pathExists(`${paths.root}.deleting`)) {
      throw new Error(`Workflow schedule ${definition.scheduleId} has an incomplete deletion`);
    }
    const temporary = path.join(
      this.root,
      `.creating-${definition.scheduleId}-${crypto.randomUUID()}`,
    );
    try {
      await fs.promises.lstat(paths.root);
      throw existsError(definition.scheduleId);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    let database: WorkflowScheduleDatabase | undefined;
    try {
      await fs.promises.mkdir(path.join(temporary, "definitions"), {
        recursive: true,
        mode: 0o700,
      });
      await writeDefinitionRevision(temporary, definition, input.template);
      await this.fault?.("create-after-revision");
      database = WorkflowScheduleDatabase.create(
        path.join(temporary, "schedule.sqlite"),
        { definition, initialStatus },
      );
      database.close();
      database = undefined;
      if (initialUnitProjection) {
        await writeWorkflowScheduleUnitProjectionIntent(
          path.join(temporary, "pending-unit-projection.json"),
          initialUnitProjection,
        );
      }
      await this.fault?.("create-after-database");
      await syncDirectory(path.join(temporary, "definitions"));
      await syncDirectory(temporary);
      await fs.promises.rename(temporary, paths.root);
      await syncDirectory(this.root);
      return await this.inspect(definition.scheduleId, {
        allowPendingUnitProjection: Boolean(initialUnitProjection),
      });
    } catch (error) {
      database?.close();
      await makeRemovable(temporary).catch(() => undefined);
      await fs.promises.rm(temporary, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  async replaceDefinition(
    input: ReplaceStoredWorkflowScheduleDefinitionInput,
  ): Promise<StoredWorkflowSchedule> {
    const action = input.action ?? "replace";
    if (action !== "replace" && action !== "renew") {
      throw new TypeError("Invalid workflow schedule definition action");
    }
    const definition = normalizeWorkflowScheduleDefinition(input.definition);
    assertTemplateBinding(definition, input.template);
    const paths = workflowSchedulePaths(this.root, definition.scheduleId);
    await this.ensureRoot();
    await assertDirectory(paths.root, `Workflow schedule ${definition.scheduleId}`);
    return await this.withScheduleLock(definition.scheduleId, async () => {
      let marker = await readPendingDefinition(paths.pendingDefinition);
      if (marker) {
        assertMarkerMatches(marker, input);
      } else {
        const reader = WorkflowScheduleDatabaseReader.open(paths.database);
        try {
          const state = reader.readState();
          if (state.revision !== input.expectedStateRevision
            || state.definitionHash !== input.expectedDefinitionHash) {
            throw new Error("Workflow schedule changed before definition replacement");
          }
          if (state.status === "expired" && action !== "renew") {
            throw new Error("An expired workflow schedule cannot replace its definition");
          }
          if (definition.definitionHash === state.definitionHash
            || reader.readDefinition(definition.definitionHash)) {
            throw new Error("Workflow schedule replacement requires a new definition revision");
          }
          if (reader.readPreparingOccurrence()) {
            throw new Error(
              "Workflow schedule definition cannot change while an occurrence is preparing",
            );
          }
          if (reader.listDefinitions().length
            >= WORKFLOW_SCHEDULE_MAXIMUM_DEFINITION_REVISIONS) {
            throw new Error(
              `Workflow schedule exceeds ${WORKFLOW_SCHEDULE_MAXIMUM_DEFINITION_REVISIONS} definition revisions`,
            );
          }
          assertIsoDate(input.at, "Workflow schedule definition registration time");
          if (Date.parse(input.at) < Date.parse(state.updatedAt)
            || Date.parse(input.at) < Date.parse(definition.createdAt)) {
            throw new Error(
              "Workflow schedule definition registration precedes durable authority",
            );
          }
          const lease = definition.execution.lease;
          if ((lease.maximumRuns !== undefined && lease.maximumRuns <= state.launchedRuns)
            || (lease.validUntil !== undefined && Date.parse(input.at) >= Date.parse(lease.validUntil))) {
            throw new Error("Workflow schedule replacement lease is exhausted or expired");
          }
        } finally {
          reader.close();
        }
        const body: PendingDefinitionBody = {
          action,
          scheduleId: definition.scheduleId,
          expectedStateRevision: input.expectedStateRevision,
          previousDefinitionHash: input.expectedDefinitionHash,
          replacementDefinitionHash: definition.definitionHash,
          templateHash: definition.template.templateHash,
          registeredAt: input.at,
        };
        // Complete immutable inputs precede the accepted intent. Recovery
        // never needs the original session or mutable resource source.
        await prepareReplacementRevision(paths.root, definition, input.template);
        marker = { ...body, markerHash: stableHash(body) };
        await atomicWrite(
          paths.pendingDefinition,
          `${stableJson(marker)}\n`,
          0o600,
        );
        await this.fault?.("replace-after-marker");
      }
      await publishReplacementRevision(paths.root, marker);
      await this.fault?.("replace-after-revision");
      const database = WorkflowScheduleDatabase.open(paths.database);
      try {
        database.activateDefinition({
          expectedRevision: marker.expectedStateRevision,
          expectedDefinitionHash: marker.previousDefinitionHash,
          definition,
          at: marker.registeredAt,
          renewExpired: marker.action === "renew",
        });
      } finally {
        database.close();
      }
      await this.fault?.("replace-after-database");
      await fs.promises.rm(paths.pendingDefinition);
      await cleanupRevisionTemporaries(paths.definitions);
      await syncDirectory(paths.root);
      return await this.inspect(definition.scheduleId);
    });
  }

  /** Finish an accepted replacement, without renewing its human challenge. */
  async recoverDefinition(scheduleId: WorkflowScheduleId): Promise<void> {
    await this.withScheduleLock(scheduleId, async () => {
      const paths = workflowSchedulePaths(this.root, scheduleId);
      const marker = await readPendingDefinition(paths.pendingDefinition);
      if (!marker) return;
      if (marker.scheduleId !== scheduleId) throw new Error("Replacement marker belongs to another schedule");
      const { definition } = await publishReplacementRevision(paths.root, marker);
      const database = WorkflowScheduleDatabase.open(paths.database);
      try {
        database.activateDefinition({
          expectedRevision: marker.expectedStateRevision,
          expectedDefinitionHash: marker.previousDefinitionHash,
          definition, at: marker.registeredAt, renewExpired: marker.action === "renew",
        });
      } finally { database.close(); }
      await fs.promises.rm(paths.pendingDefinition);
      await cleanupRevisionTemporaries(paths.definitions);
      await syncDirectory(paths.root);
    });
  }

  async recoverDefinitions(): Promise<void> {
    for (const entry of await readScheduleRootEntries(this.root)) {
      if (!SCHEDULE_DIRECTORY.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) continue;
      // A corrupt record stays visible as a failed catalog entry; it must not
      // prevent another schedule's accepted replacement from recovering.
      await this.recoverDefinition(entry.name as WorkflowScheduleId).catch(() => undefined);
    }
  }

  async transitionState(
    input: TransitionStoredWorkflowScheduleStateInput,
  ): Promise<StoredWorkflowSchedule> {
    assertWorkflowScheduleId(input.scheduleId);
    return await this.withScheduleLock(input.scheduleId, async () => {
      const stored = await this.inspect(input.scheduleId);
      if (stored.state.revision !== input.expectedStateRevision
        || stored.state.definitionHash !== input.expectedDefinitionHash) {
        throw new Error(
          "Workflow schedule changed before its state transition",
        );
      }
      const database = WorkflowScheduleDatabase.open(
        stored.paths.database,
      );
      try {
        database.transitionState({
          expectedRevision: input.expectedStateRevision,
          status: input.status,
          at: input.at,
        });
      } finally {
        database.close();
      }
      await this.fault?.("transition-after-database");
      return await this.inspect(input.scheduleId);
    });
  }

  async inspect(
    scheduleId: WorkflowScheduleId,
    options: InspectStoredWorkflowScheduleOptions = {},
  ): Promise<StoredWorkflowSchedule> {
    assertWorkflowScheduleId(scheduleId);
    const paths = workflowSchedulePaths(this.root, scheduleId);
    const pendingDeletion = await readWorkflowScheduleDeletionIntent(
      paths.pendingDeletion,
    );
    if (pendingDeletion && !options.allowPendingDeletion) {
      throw new Error(
        `Workflow schedule ${scheduleId} has an incomplete deletion`,
      );
    }
    await assertDirectory(paths.root, `Workflow schedule ${scheduleId}`);
    await assertDirectory(paths.definitions, `Workflow schedule ${scheduleId} definitions`);
    if (await pathExists(paths.pendingDefinition)) {
      throw new Error(`Workflow schedule ${scheduleId} has an incomplete definition replacement`);
    }
    const pendingUnitProjection =
      await readWorkflowScheduleUnitProjectionIntent(
        paths.pendingUnitProjection,
      );
    if (pendingUnitProjection && !options.allowPendingUnitProjection) {
      throw new Error(
        `Workflow schedule ${scheduleId} has an incomplete unit projection`,
      );
    }
    const reader = WorkflowScheduleDatabaseReader.open(paths.database);
    try {
      reader.validateIntegrity();
      const state = reader.readState();
      if (state.scheduleId !== scheduleId) {
        throw new Error("Workflow schedule directory and database identities differ");
      }
      const definitions = reader.listDefinitions();
      const directoryHashes = await listDefinitionDirectories(paths.definitions);
      const registeredHashes = definitions.map(value => value.definitionHash.slice(7)).sort();
      if (stableJson(directoryHashes) !== stableJson(registeredHashes)) {
        throw new Error("Workflow schedule definition directories differ from its database");
      }
      let current:
        | { definition: WorkflowScheduleDefinition; template: WorkflowLaunchTemplate }
        | undefined;
      for (const record of definitions) {
        const revision = await readDefinitionRevision(paths.root, record);
        if (record.definitionHash === state.definitionHash) current = revision;
      }
      if (!current) throw new Error("Workflow schedule current definition is unavailable");
      if (pendingUnitProjection
        && (pendingUnitProjection.scheduleId !== state.scheduleId
          || pendingUnitProjection.definitionHash !== state.definitionHash
          || pendingUnitProjection.stateRevision !== state.revision
          || pendingUnitProjection.stateStatus !== state.status
          || pendingUnitProjection.registeredAt !== state.updatedAt)) {
        throw new Error(
          "Workflow schedule unit projection intent differs from its state",
        );
      }
      if (pendingDeletion) {
        const challenge = pendingDeletion.challenge;
        if (challenge.scheduleId !== state.scheduleId
          || challenge.definitionHash !== state.definitionHash
          || challenge.stateRevision !== state.revision
          || challenge.stateStatus !== state.status
          || challenge.launchedRuns !== state.launchedRuns) {
          throw new Error(
            "Workflow schedule deletion intent differs from its state",
          );
        }
      }
      return Object.freeze({
        paths: Object.freeze(paths),
        state,
        definition: current.definition,
        template: current.template,
        definitions: Object.freeze([...definitions]),
        ...(pendingUnitProjection ? { pendingUnitProjection } : {}),
        ...(pendingDeletion ? { pendingDeletion } : {}),
      });
    } finally {
      reader.close();
    }
  }

  async list(
    options: ListStoredWorkflowScheduleOptions = {},
  ): Promise<WorkflowScheduleCatalogEntry[]> {
    const entries = await readScheduleRootEntries(this.root);
    const result: WorkflowScheduleCatalogEntry[] = [];
    for (const entry of entries
      .filter(value => SCHEDULE_DIRECTORY.test(value.name))
      .sort((left, right) => left.name.localeCompare(right.name))) {
      const scheduleId = entry.name as WorkflowScheduleId;
      const paths = workflowSchedulePaths(this.root, scheduleId);
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        result.push({
          scheduleId,
          paths,
          error: "Unsafe workflow schedule directory",
        });
        continue;
      }
      try {
        const stored = await this.inspect(scheduleId, {
          allowPendingUnitProjection:
            options.allowPendingUnitProjection ?? false,
          allowPendingDeletion:
            options.allowPendingDeletion ?? false,
        });
        result.push({
          scheduleId,
          paths,
          state: stored.state,
          definition: stored.definition,
        });
      } catch (error) {
        result.push({
          scheduleId,
          paths,
          error: workflowScheduleErrorMessage(error),
        });
      }
    }
    return result.sort((left, right) =>
      Date.parse(right.state?.createdAt ?? "")
        - Date.parse(left.state?.createdAt ?? "")
      || right.scheduleId.localeCompare(left.scheduleId));
  }

  /**
   * Scan only durable database evidence needed by the global admission gate.
   * Definition/template files are deliberately not reloaded on every timer
   * activation.
   */
  async listPreparingOccurrences(): Promise<
    readonly WorkflowScheduleOccurrence[]
  > {
    const entries = await readScheduleRootEntries(this.root);
    const result: WorkflowScheduleOccurrence[] = [];
    for (const entry of entries
      .filter(value => SCHEDULE_DIRECTORY.test(value.name))
      .sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        throw new Error(
          `Unsafe workflow schedule directory ${entry.name}`,
        );
      }
      const scheduleId = entry.name as WorkflowScheduleId;
      const reader = WorkflowScheduleDatabaseReader.open(
        workflowSchedulePaths(this.root, scheduleId).database,
      );
      try {
        reader.validateIntegrity();
        if (reader.readState().scheduleId !== scheduleId) {
          throw new Error(
            "Workflow schedule directory and database identities differ",
          );
        }
        const preparing = reader.readPreparingOccurrence();
        if (preparing) result.push(preparing);
      } finally {
        reader.close();
      }
    }
    return Object.freeze(result);
  }

  async resolve(reference: string): Promise<WorkflowScheduleCatalogEntry> {
    if (!/^(?:schedule_)?[a-f0-9]{4,32}$/u.test(reference)) {
      throw new TypeError("Invalid workflow schedule reference");
    }
    const entries = await this.list();
    const exact = entries.find(entry => entry.scheduleId === reference);
    if (exact) return exact;
    const body = reference.startsWith("schedule_")
      ? reference.slice("schedule_".length)
      : reference;
    const matches = entries.filter(entry =>
      entry.scheduleId.slice("schedule_".length).startsWith(body));
    if (matches.length !== 1) {
      throw new Error(matches.length
        ? `Ambiguous workflow schedule ${reference}`
        : `Unknown workflow schedule ${reference}`);
    }
    return matches[0]!;
  }

  /** Serialize one schedule's definition, state, and occurrence mutations. */
  async withScheduleLock<T>(
    scheduleId: WorkflowScheduleId,
    body: () => Promise<T>,
  ): Promise<T> {
    assertWorkflowScheduleId(scheduleId);
    await this.ensureRoot();
    const paths = workflowSchedulePaths(this.root, scheduleId);
    return await this.withLock(`${paths.root}.lock`, body);
  }

  /** Serialize machine-global scheduled-run admission across timer workers. */
  async withAdmissionLock<T>(body: () => Promise<T>): Promise<T> {
    await this.ensureRoot();
    return await this.withLock(
      path.join(this.root, ".admission.lock"),
      body,
    );
  }

  private async withLock<T>(
    lockPath: string,
    body: () => Promise<T>,
  ): Promise<T> {
    await fs.promises.mkdir(path.dirname(lockPath), {
      recursive: true,
      mode: 0o700,
    });
    // A new suffix deliberately leaves obsolete PID directories inert.
    return await withFileLock(`${lockPath}.flock`, body);
  }
}

export function workflowSchedulePaths(
  rootInput: string,
  scheduleId: WorkflowScheduleId,
): WorkflowSchedulePaths {
  assertWorkflowScheduleId(scheduleId);
  const root = path.join(path.resolve(rootInput), scheduleId);
  return {
    root,
    database: path.join(root, "schedule.sqlite"),
    definitions: path.join(root, "definitions"),
    pendingDefinition: path.join(root, "pending-definition.json"),
    pendingUnitProjection: path.join(
      root,
      "pending-unit-projection.json",
    ),
    pendingDeletion: workflowScheduleDeletionIntentPath(
      path.resolve(rootInput),
      scheduleId,
    ),
  };
}

export function workflowScheduleDefinitionPaths(
  scheduleRootInput: string,
  definitionHash: string,
): { root: string; definition: string; template: string } {
  if (!/^sha256:[a-f0-9]{64}$/u.test(definitionHash)) {
    throw new TypeError("Invalid workflow schedule definition hash");
  }
  const root = path.join(
    path.resolve(scheduleRootInput),
    "definitions",
    definitionHash.slice(7),
  );
  return {
    root,
    definition: path.join(root, "definition.json"),
    template: path.join(root, "template"),
  };
}

async function writeDefinitionRevision(
  scheduleRoot: string,
  definition: WorkflowScheduleDefinition,
  template: WorkflowLaunchTemplate,
): Promise<void> {
  const paths = workflowScheduleDefinitionPaths(scheduleRoot, definition.definitionHash);
  await fs.promises.mkdir(paths.root, { recursive: false, mode: 0o700 });
  await writeDefinitionRevisionContents(paths.root, definition, template);
}

async function prepareReplacementRevision(
  scheduleRoot: string,
  definition: WorkflowScheduleDefinition,
  template: WorkflowLaunchTemplate,
): Promise<void> {
  const target = replacementRevisionPath(scheduleRoot, definition.definitionHash);
  try {
    await assertDirectory(target, "Workflow schedule accepted replacement");
    const restored = await readRevisionContents(target);
    if (stableJson(restored.definition) !== stableJson(definition)
      || stableJson(workflowScheduleLaunchTemplateBinding(restored.template))
        !== stableJson(definition.template)) {
      throw new Error("Existing workflow schedule definition revision differs");
    }
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const definitions = path.join(path.resolve(scheduleRoot), "definitions");
  const temporary = path.join(
    definitions,
    `.revision-${definition.definitionHash.slice(7)}-${crypto.randomUUID()}`,
  );
  try {
    await fs.promises.mkdir(temporary, { mode: 0o700 });
    await writeDefinitionRevisionContents(temporary, definition, template);
    await fs.promises.rename(temporary, target);
    await syncDirectory(definitions);
  } catch (error) {
    await makeRemovable(temporary).catch(() => undefined);
    await fs.promises.rm(temporary, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

function replacementRevisionPath(root: string, hash: string): string {
  return path.join(root, "definitions", `.revision-${hash.slice(7)}-accepted`);
}

async function publishReplacementRevision(root: string, marker: PendingDefinition) {
  const final = workflowScheduleDefinitionPaths(root, marker.replacementDefinitionHash).root;
  const staged = replacementRevisionPath(root, marker.replacementDefinitionHash);
  const present = await pathExists(final);
  const revision = await readRevisionContents(present ? final : staged);
  if (revision.definition.scheduleId !== marker.scheduleId
    || revision.definition.definitionHash !== marker.replacementDefinitionHash
    || revision.definition.template.templateHash !== marker.templateHash) {
    throw new Error("Accepted replacement inputs changed authority");
  }
  if (!present) {
    await fs.promises.rename(staged, final);
    await syncDirectory(path.dirname(final));
  }
  return revision;
}

async function readRevisionContents(root: string) {
  await assertDirectory(root, "Workflow schedule definition revision");
  if (stableJson((await fs.promises.readdir(root)).sort()) !== stableJson(["definition.json", "template"])) {
    throw new Error("Workflow schedule definition revision has unexpected files");
  }
  const [definition, template] = await Promise.all([
    readDefinition(path.join(root, "definition.json")),
    readWorkflowScheduleLaunchTemplate(path.join(root, "template")),
  ]);
  assertTemplateBinding(definition, template);
  return { definition, template };
}

async function writeDefinitionRevisionContents(
  revisionRoot: string,
  definition: WorkflowScheduleDefinition,
  template: WorkflowLaunchTemplate,
): Promise<void> {
  await Promise.all([
    writeExclusive(
      path.join(revisionRoot, "definition.json"),
      `${stableJson(definition)}\n`,
      0o600,
    ),
    writeWorkflowScheduleLaunchTemplate(
      path.join(revisionRoot, "template"),
      template,
    ),
  ]);
  await syncDirectory(revisionRoot);
}

async function readDefinitionRevision(
  scheduleRoot: string,
  record: WorkflowScheduleDefinitionRecord,
  checkRegistration = true,
): Promise<{
  definition: WorkflowScheduleDefinition;
  template: WorkflowLaunchTemplate;
}> {
  const paths = workflowScheduleDefinitionPaths(scheduleRoot, record.definitionHash);
  await assertDirectory(paths.root, "Workflow schedule definition revision");
  const entries = (await fs.promises.readdir(paths.root)).sort();
  if (stableJson(entries) !== stableJson(["definition.json", "template"])) {
    throw new Error("Workflow schedule definition revision has unexpected files");
  }
  const [definition, template] = await Promise.all([
    readDefinition(paths.definition),
    readWorkflowScheduleLaunchTemplate(paths.template),
  ]);
  if (definition.scheduleId !== record.scheduleId
    || definition.definitionHash !== record.definitionHash
    || definition.template.templateHash !== record.templateHash
    || definition.createdAt !== record.definitionCreatedAt
    || (checkRegistration
      && Date.parse(record.registeredAt) < Date.parse(definition.createdAt))) {
    throw new Error("Workflow schedule definition revision differs from its database");
  }
  assertTemplateBinding(definition, template);
  return { definition, template };
}

async function readDefinition(file: string): Promise<WorkflowScheduleDefinition> {
  const source = await readBoundedTextFile(file, DEFINITION_BYTES);
  let value: unknown;
  try { value = JSON.parse(source); }
  catch { throw new Error("Workflow schedule definition is not JSON"); }
  if (source !== `${stableJson(value)}\n`) {
    throw new Error("Workflow schedule definition is not canonical");
  }
  return normalizeWorkflowScheduleDefinition(value);
}

function assertTemplateBinding(
  definition: WorkflowScheduleDefinition,
  template: WorkflowLaunchTemplate,
): void {
  const binding = workflowScheduleLaunchTemplateBinding(template);
  if (stableJson(binding) !== stableJson(definition.template)) {
    throw new Error("Workflow schedule definition differs from its launch template");
  }
}

async function listDefinitionDirectories(directory: string): Promise<string[]> {
  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  const result: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".revision-")) continue;
    if (!entry.isDirectory() || entry.isSymbolicLink()
      || !DEFINITION_DIRECTORY.test(entry.name)) {
      throw new Error(`Unsafe workflow schedule definition entry ${entry.name}`);
    }
    result.push(entry.name);
  }
  return result.sort();
}

async function readPendingDefinition(
  file: string,
): Promise<PendingDefinition | undefined> {
  let source: string;
  try { source = await readBoundedTextFile(file, MARKER_BYTES); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let value: unknown;
  try { value = JSON.parse(source); }
  catch { throw new Error("Workflow schedule pending definition marker is not JSON"); }
  if (source !== `${stableJson(value)}\n`
    || !value
    || typeof value !== "object"
    || Array.isArray(value)) {
    throw new Error("Workflow schedule pending definition marker is invalid");
  }
  const marker = value as unknown as PendingDefinition;
  const expected = [
    "action",
    "expectedStateRevision",
    "markerHash",
    "previousDefinitionHash",
    "registeredAt",
    "replacementDefinitionHash",
    "scheduleId",
    "templateHash",
  ].sort();
  if (stableJson(Object.keys(value).sort()) !== stableJson(expected)) {
    throw new Error("Workflow schedule pending definition marker has unexpected fields");
  }
  assertWorkflowScheduleId(marker.scheduleId);
  if ((marker.action !== "replace" && marker.action !== "renew")
    || !Number.isSafeInteger(marker.expectedStateRevision)
    || marker.expectedStateRevision < 1
    || !/^sha256:[a-f0-9]{64}$/u.test(marker.previousDefinitionHash)
    || !/^sha256:[a-f0-9]{64}$/u.test(marker.replacementDefinitionHash)
    || !/^sha256:[a-f0-9]{64}$/u.test(marker.templateHash)
    || !/^sha256:[a-f0-9]{64}$/u.test(marker.markerHash)
    || new Date(marker.registeredAt).toISOString() !== marker.registeredAt) {
    throw new Error("Workflow schedule pending definition marker fields are invalid");
  }
  const { markerHash, ...body } = marker;
  if (stableHash(body) !== markerHash) {
    throw new Error("Workflow schedule pending definition marker hash is corrupt");
  }
  return Object.freeze(marker);
}

function assertMarkerMatches(
  marker: PendingDefinition,
  input: ReplaceStoredWorkflowScheduleDefinitionInput,
): void {
  if (marker.scheduleId !== input.definition.scheduleId
    || marker.action !== (input.action ?? "replace")
    || marker.expectedStateRevision !== input.expectedStateRevision
    || marker.previousDefinitionHash !== input.expectedDefinitionHash
    || marker.replacementDefinitionHash !== input.definition.definitionHash
    || marker.templateHash !== input.definition.template.templateHash
    || marker.registeredAt !== input.at) {
    throw new Error("Another incomplete workflow schedule definition replacement blocks this schedule");
  }
}

async function cleanupRevisionTemporaries(directory: string): Promise<void> {
  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.name.startsWith(".revision-")) continue;
    const target = path.join(directory, entry.name);
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      throw new Error(`Unsafe workflow schedule revision temporary ${entry.name}`);
    }
    await makeRemovable(target);
    await fs.promises.rm(target, { recursive: true, force: false });
  }
}

async function atomicWrite(file: string, contents: string, mode: number): Promise<void> {
  const directory = path.dirname(file);
  const temporary = path.join(
    directory,
    `.${path.basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  const handle = await fs.promises.open(temporary, "wx", mode);
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fs.promises.rm(temporary, { force: true });
    throw error;
  }
  await handle.close();
  try {
    await fs.promises.rename(temporary, file);
    await syncDirectory(directory);
  } catch (error) {
    await fs.promises.rm(temporary, { force: true });
    throw error;
  }
}

async function writeExclusive(
  file: string,
  contents: string,
  mode: number,
): Promise<void> {
  const handle = await fs.promises.open(file, "wx", mode);
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function assertDirectory(directory: string, label: string): Promise<void> {
  const stat = await fs.promises.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`${label} is unsafe`);
  }
}

async function readScheduleRootEntries(root: string): Promise<fs.Dirent[]> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Unsafe workflow schedule root");
  }
  return await fs.promises.readdir(root, { withFileTypes: true });
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.promises.open(directory, fs.constants.O_RDONLY);
  try { await handle.sync(); } finally { await handle.close(); }
}

async function pathExists(target: string): Promise<boolean> {
  try { await fs.promises.lstat(target); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function makeRemovable(target: string): Promise<void> {
  let stat: fs.Stats;
  try { stat = await fs.promises.lstat(target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    await fs.promises.chmod(target, 0o700);
    for (const name of await fs.promises.readdir(target)) {
      await makeRemovable(path.join(target, name));
    }
  } else if (!stat.isSymbolicLink()) {
    await fs.promises.chmod(target, 0o600).catch(() => undefined);
  }
}

function existsError(scheduleId: WorkflowScheduleId): NodeJS.ErrnoException {
  const error = new Error(
    `Workflow schedule ${scheduleId} already exists`,
  ) as NodeJS.ErrnoException;
  error.code = "EEXIST";
  return error;
}
