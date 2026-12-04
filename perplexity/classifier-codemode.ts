import { join } from "node:path";
import {
  createCodemodeExtension,
  getAgentDir,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_CLASSIFIER,
  DecisionIndexCache,
  type CapabilitiesReport,
} from "./classifier-index.ts";

const API_DESCRIPTION = `
Classifier API extensions:
- models.classify(context) or models.classify(undefined, context) uses perplexity/pplx-decider-v1.1-27b in code; models.classify(model, context) keeps an explicit choice. There is no automatic fallback.
- models.getAvailableOfType("classifier", provider?) preserves catalog entries and adds default and capabilities (cached Decision Index evidence).
- models.getCapabilitiesOfType("classifier", provider?) returns a formatted comparison with side-by-side text categories, public/private score components, vision benchmarks, provenance, and freshness. Structured capabilities.benchmark.text.benchmarks exposes individual text metrics, coverage, tracks, and index-exclusion notes.
`;

export interface ClassifierReports {
  all: CapabilitiesReport;
  providers: Record<string, string>;
  empty: string;
}

function prelude(reports: ClassifierReports): string {
  return `
const models = ((native, reports) => Object.freeze({
  ...native,
  classify(modelOrContext, context) {
    const fallback = ${JSON.stringify(DEFAULT_CLASSIFIER)};
    if (context === undefined) return native.classify(fallback, modelOrContext);
    return native.classify(modelOrContext ?? fallback, context);
  },
  async getAvailableOfType(type, provider) {
    const available = await native.getAvailableOfType(type, provider);
    if (type !== "classifier") return available;
    const report = reports.all;
    return available.map(model => {
      const entry = report.models.find(item => item.provider === model.provider && item.id === model.id);
      return { ...model, default: entry?.default ?? false, capabilities: entry ? {
        source: report.source,
        edition: report.edition,
        fetchedAt: report.fetchedAt,
        textUpdatedAt: report.textUpdatedAt,
        visionUpdatedAt: report.visionUpdatedAt,
        stale: report.stale,
        refreshError: report.refreshError,
        benchmarkMatch: entry.benchmarkMatch,
        benchmark: entry.benchmark,
      } : null };
    });
  },
  async getCapabilitiesOfType(type, provider) {
    if (type !== "classifier") throw new Error('getCapabilitiesOfType currently supports "classifier" only');
    if (provider == null) return reports.all.formatted;
    if (typeof provider !== "string") throw new Error("provider must be a string");
    return Object.hasOwn(reports.providers, provider) ? reports.providers[provider] : reports.empty;
  },
}))(globalThis.models, ${JSON.stringify(reports)});
`;
}

/** Keep the native options line first, including its validation and deadlines. */
export function withClassifierApi(code: string, reports: ClassifierReports): string {
  const setup = prelude(reports);
  const newline = code.indexOf("\n");
  const first = newline < 0 ? code : code.slice(0, newline);
  if (/^[ \t]*\/\/ @options:/u.test(first)) {
    return `${first}\n${setup}${newline < 0 ? "" : code.slice(newline + 1)}`;
  }
  return `${setup}${code}`;
}

export default function registerClassifierCodemode(pi: ExtensionAPI): void {
  const cache = new DecisionIndexCache(
    join(getAgentDir(), "cache", "classifiers", "decision-index.json"),
  );
  let controller = new AbortController();
  let loaded: Promise<void> = Promise.resolve();
  pi.on("session_start", () => {
    controller = new AbortController();
    const signal = controller.signal;
    loaded = cache.load();
    void loaded.then(async () => {
      if (!signal.aborted && cache.stale && !/^(1|true|yes)$/iu.test(process.env.PI_OFFLINE ?? "")) {
        await cache.refresh(signal);
      }
    }).catch(() => { /* A last-good cache and refreshError remain available. */ });
  });
  pi.on("session_shutdown", () => { controller.abort(); });

  pi.registerCommand("classifier-index-refresh", {
    description: "Refresh cached Decision Index benchmark evidence",
    handler: async (_args, ctx) => {
      await loaded;
      try {
        await cache.refresh(controller.signal);
        ctx.ui.notify(`Decision Index refreshed (${cache.snapshot?.edition}).`, "info");
      } catch {
        ctx.ui.notify(`Decision Index refresh failed; keeping the cache: ${cache.refreshError}`, "warning");
      }
    },
  });

  // Use Pi's public factory and replace only its script setup and API description.
  // The built-in is replaceable, so no duplicate codemode tool runs alongside this.
  const registerTool: ExtensionAPI["registerTool"] = (tool) => {
    pi.registerTool({
      ...tool,
      description: tool.description + API_DESCRIPTION,
      prepareLoadout: (loadout) => {
        const changes = tool.prepareLoadout?.(loadout);
        return {
          ...changes,
          descriptions: {
            ...changes?.descriptions,
            codemode: (changes?.descriptions?.codemode ?? tool.description) + API_DESCRIPTION,
          },
        };
      },
      execute: async (id, params, signal, onUpdate, ctx) => {
        const input = params as Record<string, unknown>;
        if (typeof input.code !== "string") throw new Error("codemode expects JavaScript source");
        await loaded;
        const available = await ctx.modelRegistry.getAvailableOfType(
          "classifier", undefined, { signal },
        );
        const reports: ClassifierReports = {
          all: cache.report(available),
          providers: Object.fromEntries(
            [...new Set(available.map((model) => model.provider))].map((provider) => [
              provider,
              cache.report(available.filter((model) => model.provider === provider)).formatted,
            ]),
          ),
          empty: cache.report([]).formatted,
        };
        return tool.execute(id, {
          ...input, code: withClassifierApi(input.code, reports),
        } as typeof params, signal, onUpdate, ctx);
      },
    });
  };
  void createCodemodeExtension()(new Proxy(pi, {
    get(target, name, receiver) {
      return name === "registerTool" ? registerTool : Reflect.get(target, name, receiver);
    },
  }));
}
