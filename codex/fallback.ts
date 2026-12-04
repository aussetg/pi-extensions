import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { assessQuota, describeReset, fetchQuota, type QuotaAssessment } from "./quota.ts";

const CODEX_PROVIDER = "openai-codex";
const DEFAULT_FALLBACK_MODEL = "zai/glm-5.3";
const PROBE_TIMEOUT_MS = 6_000;
const STATE_TTL_MS = 5 * 60_000;

// Terminal ChatGPT-plan exhaustion signatures, matched against the surfaced
// assistant error. Transient throttles ("rate limited, retry in 30s") keep
// using codex and Pi's own retry machinery.
const USAGE_LIMIT_ERROR_RE = /usage.?limit|usage_not_included|insufficient_quota|out of codex messages|quota exceeded/i;

type Model = { provider: string; id?: string };

type QuotaState = QuotaAssessment & { until: number };

type ProbeContext = { model?: { provider: string; id?: string; baseUrl?: string }; modelRegistry: any };

let state: QuotaState | undefined;

function isCodexModel(model: unknown): model is Model {
	return !!model && typeof model === "object" && (model as Model).provider === CODEX_PROVIDER;
}

/**
 * Cached usage answer. Probes the backend at most once per TTL and fails open
 * (returns undefined, keeps codex) when the probe cannot answer.
 */
async function quotaState(ctx: ProbeContext): Promise<QuotaAssessment | undefined> {
	if (!isCodexModel(ctx.model)) return undefined;
	const now = Date.now();
	if (state && state.until > now) return state;
	try {
		const assessment = assessQuota(await fetchQuota(ctx, PROBE_TIMEOUT_MS));
		state = { ...assessment, until: now + STATE_TTL_MS };
		return state;
	} catch {
		return undefined;
	}
}

function markOutOfQuota(reason: string): void {
	state = { out: true, reason, until: Date.now() + STATE_TTL_MS };
}

function fallbackReference(): { provider: string; id?: string } {
	const ref = (process.env.PI_CODEX_FALLBACK_MODEL || DEFAULT_FALLBACK_MODEL).trim();
	const slash = ref.indexOf("/");
	return slash > 0 ? { provider: ref.slice(0, slash), id: ref.slice(slash + 1) } : { provider: ref };
}

function findFallbackModel(ctx: ProbeContext): Model | undefined {
	const wanted = fallbackReference();
	const models = (ctx.modelRegistry?.getAvailable?.() ?? []) as Model[];
	return models.find((model) => model.provider === wanted.provider && (wanted.id === undefined || model.id === wanted.id));
}

async function switchToFallback(pi: ExtensionAPI, ctx: ProbeContext & { hasUI: boolean; ui: any }, why: string): Promise<boolean> {
	const target = findFallbackModel(ctx);
	if (!target) {
		if (ctx.hasUI) ctx.ui.notify(`ChatGPT plan is out of quota but ${fallbackReference().provider} is not available`, "error");
		return false;
	}

	const from = isCodexModel(ctx.model) ? `${ctx.model.provider}/${ctx.model.id}` : "codex";
	const switched = await pi.setModel(target as never);
	if (ctx.hasUI) {
		const reset = state?.resetAt ? ` · ${describeReset(state.resetAt)}` : "";
		ctx.ui.notify(
			switched ? `${why} — switched ${from} → ${target.provider}/${target.id}${reset}` : `Could not switch to ${target.provider}/${target.id}: no auth available`,
			switched ? "warning" : "error",
		);
	}
	return switched;
}

/**
 * The run must end on the quota error itself, so the last projected message
 * entry decides. Returns its entry id (for a context edit) and error text.
 */
function findQuotaFailure(contextEntries: Array<{ sourceEntry: any }>): { entryId: string; errorMessage: string } | undefined {
	for (let i = contextEntries.length - 1; i >= 0; i--) {
		const source = contextEntries[i].sourceEntry;
		if (source.type !== "message") continue;
		const message = source.message;
		if (message.role !== "assistant" || message.stopReason !== "error") return undefined;
		const errorMessage = String(message.errorMessage ?? "");
		return USAGE_LIMIT_ERROR_RE.test(errorMessage) ? { entryId: source.id, errorMessage } : undefined;
	}
	return undefined;
}

export default function registerFallback(pi: ExtensionAPI): void {
	// Conversation start: decide before the first prompt is built, so the
	// initial system prompt and tool profile match the model that will run.
	pi.on("session_start", async (_event, ctx) => {
		if (!isCodexModel(ctx.model)) return;
		ctx.ui.setStatus("codex-quota", "codex quota…");
		try {
			const assessment = await quotaState(ctx);
			if (assessment?.out) await switchToFallback(pi, ctx, "ChatGPT plan is out of quota");
		} finally {
			ctx.ui.setStatus("codex-quota", undefined);
		}
	});

	// Manual selection of a codex model while out of quota: redirect, same rule.
	pi.on("model_select", async (event, ctx) => {
		if (event.source === "restore" || !isCodexModel(event.model)) return;
		const assessment = await quotaState(ctx);
		if (assessment?.out) await switchToFallback(pi, ctx, "ChatGPT plan is out of quota");
	});

	// Mid-conversation: the codex attempt died on the usage limit. Drop the dead
	// assistant message from context, note the switch, and retry once on glm.
	pi.on("agent_before_settle", async (event, ctx) => {
		if (event.outcome !== "error" || !isCodexModel(ctx.model)) return;

		const failure = findQuotaFailure(event.context.contextEntries);
		if (!failure) return;

		markOutOfQuota("usage_limit_reached");

		const target = findFallbackModel(ctx);
		if (!target || !(await pi.setModel(target as never))) {
			if (ctx.hasUI) ctx.ui.notify(`ChatGPT quota exhausted and no ${fallbackReference().provider} fallback available`, "error");
			return;
		}

		if (ctx.hasUI) ctx.ui.notify(`ChatGPT quota exhausted — continuing with ${target.provider}/${target.id}`, "warning");

		return {
			entries: [
				...event.entries,
				{ type: "context_edit", targetId: failure.entryId, replacement: null },
				{
					type: "custom_message",
					customType: "codex-fallback",
					content:
						`The ChatGPT plan ran out of quota and the previous model attempt failed without producing output (${failure.errorMessage}). ` +
						`The session now runs on ${target.provider}/${target.id}. Continue the pending task from the context above.`,
					display: true,
					details: { from: CODEX_PROVIDER, to: `${target.provider}/${target.id}`, error: failure.errorMessage },
				},
			],
			continue: true,
		};
	});
}
