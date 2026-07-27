import {
  canonicalJsonObject,
  deepFreezeJson,
  scalarLength,
} from "../definition/canonical-json.js";
import type {
  WorkflowCapability,
  WorkflowCandidateWriteSite,
  WorkflowDescriptor,
  WorkflowDynamicResourceUse,
  WorkflowReview,
} from "../definition/workflow-types.js";
import type { SafetyConfiguration } from "../runtime/durable-types.js";
import type { WorkflowLaunchTemplate } from "../runtime/workflow-launch-template.js";
import type { JsonObject, JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import {
  assertWorkflowScheduleId,
  createWorkflowScheduleChallenge,
} from "./contracts.js";
import { workflowScheduleLaunchTemplateBinding } from "./template-store.js";
import type {
  WorkflowScheduleCalendar,
  WorkflowScheduleDefinition,
  WorkflowScheduleExecutionPolicy,
  WorkflowScheduleId,
  WorkflowScheduleProjectBinding,
} from "./types.js";

const HASH = /^sha256:[a-f0-9]{64}$/u;
const CHECK_ID = /^[a-z][a-z0-9-]{0,127}$/u;
const REVIEW_BYTES = 16 * 1024 * 1024;
const REVIEW_CHECKS = 64;
const REVIEW_SUMMARY_SCALARS = 512;
const REVIEW_LIMITS = Object.freeze({
  maxBytes: REVIEW_BYTES,
  maxDepth: 64,
  maxNodes: 100_000,
  maxStringScalars: 1_000_000,
});

export type WorkflowScheduleReadinessStatus = "ready" | "warning" | "blocked";

export interface WorkflowScheduleReadinessCheck {
  id: string;
  status: WorkflowScheduleReadinessStatus;
  summary: string;
}

export interface WorkflowScheduleReadiness {
  checks: readonly WorkflowScheduleReadinessCheck[];
  hash: string;
}

export interface WorkflowScheduleReviewedAgentResource {
  sourceSite: string;
  selector: string;
  bindingHash: string;
  profileHash: string;
  routeHash: string;
  model: string;
  thinking: string;
}

export interface WorkflowScheduleReviewedCommandResource {
  sourceSite: string;
  selector: string;
  bindingHash: string;
  profileHash: string;
  executorHash: string;
}

export interface WorkflowScheduleReviewedVerificationResource {
  selector: string;
  bindingHash: string;
  profileHash: string;
  environmentHash: string;
  reviewer?: {
    profileHash: string;
    routeHash: string;
    model: string;
    thinking: string;
  };
}

export interface WorkflowScheduleReviewedMeasurementResource {
  selector: string;
  bindingHash: string;
  profileHash: string;
}

export interface WorkflowScheduleResourceReview {
  templateHash: string;
  routeSnapshotHash: string;
  staticResourcesHash: string;
  agents: readonly WorkflowScheduleReviewedAgentResource[];
  commands: readonly WorkflowScheduleReviewedCommandResource[];
  verifications: readonly WorkflowScheduleReviewedVerificationResource[];
  measurements: readonly WorkflowScheduleReviewedMeasurementResource[];
  measurementRuntimeHash?: string;
}

export interface WorkflowScheduleWorkflowReview {
  id: string;
  title?: string;
  description: string;
  exposure: "human" | "model";
  policyHash: string;
  sourceHash: string;
  executableSourceHash: string;
  definitionHash: string;
  input: JsonObject;
  inputHash: string;
  capabilities: readonly WorkflowCapability[];
  descriptors: readonly WorkflowDescriptor[];
  review: WorkflowReview;
  dynamicResources: readonly WorkflowDynamicResourceUse[];
  candidateWrites: readonly WorkflowCandidateWriteSite[];
}

export interface WorkflowScheduleReviewBody {
  scheduleId: WorkflowScheduleId;
  definitionHash: string;
  name: string;
  workflow: WorkflowScheduleWorkflowReview;
  project: WorkflowScheduleProjectBinding;
  calendar: WorkflowScheduleCalendar;
  nextElapses: readonly string[];
  execution: WorkflowScheduleExecutionPolicy;
  safety: SafetyConfiguration;
  resources: WorkflowScheduleResourceReview;
  readiness: WorkflowScheduleReadiness;
}

export interface WorkflowScheduleReviewRecord extends WorkflowScheduleReviewBody {
  reviewHash: string;
}

export function createWorkflowScheduleReadiness(
  checksInput: readonly WorkflowScheduleReadinessCheck[],
): WorkflowScheduleReadiness {
  if (!Array.isArray(checksInput)
    || checksInput.length < 1
    || checksInput.length > REVIEW_CHECKS) {
    throw new TypeError("Workflow schedule readiness requires bounded checks");
  }
  const checks = checksInput.map((value) => normalizeReadinessCheck(value))
    .sort((left, right) => left.id.localeCompare(right.id));
  if (checks.some((value, index) => index > 0 && value.id === checks[index - 1]!.id)) {
    throw new TypeError("Workflow schedule readiness contains duplicate checks");
  }
  const body = { checks };
  return deepFreezeJson({
    ...body,
    hash: stableHash(body),
  } as unknown as JsonValue) as unknown as WorkflowScheduleReadiness;
}

export function createWorkflowScheduleReview(input: {
  definition: WorkflowScheduleDefinition;
  template: WorkflowLaunchTemplate;
  nextElapses: readonly string[];
  readiness: WorkflowScheduleReadiness;
}): WorkflowScheduleReviewRecord {
  const binding = workflowScheduleLaunchTemplateBinding(input.template);
  if (input.definition.template.templateHash !== binding.templateHash) {
    throw new TypeError("Workflow schedule review template differs from its definition");
  }
  const invocation = input.template.invocation;
  const resources = resourceReview(input.template, binding.templateHash);
  const body: WorkflowScheduleReviewBody = {
    scheduleId: input.definition.scheduleId,
    definitionHash: input.definition.definitionHash,
    name: input.definition.name,
    workflow: {
      id: invocation.workflowId,
      ...(invocation.title ? { title: invocation.title } : {}),
      description: invocation.description,
      exposure: invocation.exposure,
      policyHash: invocation.launch.policyHash,
      sourceHash: invocation.sourceHash,
      executableSourceHash: invocation.executableSourceHash,
      definitionHash: invocation.definitionHash,
      input: invocation.input,
      inputHash: invocation.inputHash,
      capabilities: invocation.review.capabilities,
      descriptors: invocation.descriptors,
      review: invocation.review,
      dynamicResources: invocation.review.dynamicResources,
      candidateWrites: invocation.review.candidateWrites,
    },
    project: input.definition.project,
    calendar: input.definition.calendar,
    nextElapses: [...input.nextElapses],
    execution: input.definition.execution,
    safety: input.definition.safety,
    resources,
    readiness: normalizeWorkflowScheduleReadiness(input.readiness),
  };
  const canonical = canonicalJsonObject(body as unknown as JsonObject, REVIEW_LIMITS);
  const review = {
    ...canonical,
    reviewHash: stableHash(canonical),
  };
  return normalizeWorkflowScheduleReview(review);
}

export function normalizeWorkflowScheduleReadiness(
  value: unknown,
): WorkflowScheduleReadiness {
  const record = plainRecord(value, "Workflow schedule readiness");
  assertExactKeys(record, ["checks", "hash"], "Workflow schedule readiness");
  if (!Array.isArray(record.checks)) {
    throw new TypeError("Workflow schedule readiness checks must be an array");
  }
  const normalized = createWorkflowScheduleReadiness(
    record.checks as unknown as WorkflowScheduleReadinessCheck[],
  );
  if (record.hash !== normalized.hash) {
    throw new TypeError("Workflow schedule readiness hash does not match its checks");
  }
  return normalized;
}

export function normalizeWorkflowScheduleReview(
  value: unknown,
): WorkflowScheduleReviewRecord {
  const review = canonicalJsonObject(value, REVIEW_LIMITS);
  assertExactKeys(review, [
    "calendar",
    "definitionHash",
    "execution",
    "name",
    "nextElapses",
    "project",
    "readiness",
    "resources",
    "reviewHash",
    "safety",
    "scheduleId",
    "workflow",
  ], "Workflow schedule review");
  assertWorkflowScheduleId(review.scheduleId);
  assertHash(review.definitionHash, "workflow schedule review definition hash");
  assertHash(review.reviewHash, "workflow schedule review hash");
  const { reviewHash, ...body } = review;
  if (stableHash(body) !== reviewHash) {
    throw new TypeError("Workflow schedule review hash does not match its body");
  }
  normalizeWorkflowScheduleReadiness(review.readiness);
  createWorkflowScheduleChallenge({
    action: "create",
    scheduleId: review.scheduleId,
    definitionHash: review.definitionHash as string,
    reviewHash: review.reviewHash as string,
    nextElapses: review.nextElapses as string[],
  });
  return deepFreezeJson(review) as unknown as WorkflowScheduleReviewRecord;
}

function resourceReview(
  template: WorkflowLaunchTemplate,
  templateHash: string,
): WorkflowScheduleResourceReview {
  const staticResources = template.staticResources;
  const agents = Object.entries(staticResources.agents)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([sourceSite, resource]) => {
      const route = plainRecord(resource.authority.route, "Scheduled agent route");
      return {
        sourceSite,
        selector: resource.selector,
        bindingHash: resource.hash,
        profileHash: requiredHash(resource.authority.profileHash, "scheduled agent profile"),
        routeHash: requiredHash(resource.authority.routeHash, "scheduled agent route"),
        model: requiredText(route.model, "scheduled agent model"),
        thinking: requiredText(route.thinking, "scheduled agent thinking"),
      };
    });
  const commands = Object.entries(staticResources.commands)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([sourceSite, resource]) => ({
      sourceSite,
      selector: resource.selector,
      bindingHash: resource.hash,
      profileHash: requiredHash(resource.authority.profileHash, "scheduled command profile"),
      executorHash: requiredHash(resource.authority.executorHash, "scheduled command executor"),
    }));
  const verifications = Object.entries(staticResources.verifications)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, resource]) => {
      const reviewerValue = resource.authority.reviewer;
      const reviewer = reviewerValue === undefined
        ? undefined
        : (() => {
            const value = plainRecord(reviewerValue, "Scheduled verification reviewer");
            const route = plainRecord(value.route, "Scheduled verification reviewer route");
            return {
              profileHash: requiredHash(
                value.profileHash,
                "scheduled verification reviewer profile",
              ),
              routeHash: requiredHash(
                value.routeHash,
                "scheduled verification reviewer route",
              ),
              model: requiredText(route.model, "scheduled verification reviewer model"),
              thinking: requiredText(
                route.thinking,
                "scheduled verification reviewer thinking",
              ),
            };
          })();
      return {
        selector: resource.selector,
        bindingHash: resource.hash,
        profileHash: requiredHash(
          resource.authority.profileHash,
          "scheduled verification profile",
        ),
        environmentHash: requiredHash(
          resource.authority.environmentHash,
          "scheduled verification environment",
        ),
        ...(reviewer ? { reviewer } : {}),
      };
    });
  const measurements = Object.entries(staticResources.measurements)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, resource]) => ({
      selector: resource.selector,
      bindingHash: resource.hash,
      profileHash: requiredHash(
        resource.profile.hash,
        "scheduled measurement profile",
      ),
    }));
  return {
    templateHash,
    routeSnapshotHash: template.routeSnapshotHash,
    staticResourcesHash: template.staticResources.hash,
    agents,
    commands,
    verifications,
    measurements,
    ...(staticResources.measurementRuntime
      ? { measurementRuntimeHash: staticResources.measurementRuntime.hash }
      : {}),
  };
}

function normalizeReadinessCheck(
  value: WorkflowScheduleReadinessCheck,
): WorkflowScheduleReadinessCheck {
  const record = plainRecord(value, "Workflow schedule readiness check");
  assertExactKeys(record, ["id", "status", "summary"], "Workflow schedule readiness check");
  if (typeof record.id !== "string" || !CHECK_ID.test(record.id)) {
    throw new TypeError("Invalid workflow schedule readiness check id");
  }
  if (record.status !== "ready"
    && record.status !== "warning"
    && record.status !== "blocked") {
    throw new TypeError("Invalid workflow schedule readiness check status");
  }
  if (typeof record.summary !== "string"
    || record.summary.length === 0
    || scalarLength(record.summary) > REVIEW_SUMMARY_SCALARS
    || /[\u0000-\u001f\u007f]/u.test(record.summary)) {
    throw new TypeError("Invalid workflow schedule readiness check summary");
  }
  return {
    id: record.id,
    status: record.status,
    summary: record.summary,
  };
}

function plainRecord(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value as JsonObject;
}

function assertExactKeys(
  value: JsonObject,
  expected: readonly string[],
  label: string,
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length
    || actual.some((key, index) => key !== wanted[index])) {
    throw new TypeError(`${label} has unexpected or missing properties`);
  }
}

function assertHash(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !HASH.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function requiredHash(value: unknown, label: string): string {
  assertHash(value, label);
  return value;
}

function requiredText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0
    || scalarLength(value) > 512
    || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}
