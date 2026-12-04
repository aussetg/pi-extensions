import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ClassifierModel } from "@earendil-works/pi-ai";

export const DEFAULT_CLASSIFIER = {
  provider: "perplexity",
  id: "pplx-decider-v1.1-27b",
} as const;
export const INDEX_URL =
  "https://huggingface.co/spaces/multimodalart/jev-decision-index";
const DATA_URL = `${INDEX_URL}/resolve/main/data`;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_CACHE_BYTES = 3 * MAX_BYTES + 1024;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

type RecordValue = Record<string, unknown>;
type Documents = { index: unknown; v03: unknown; vision: unknown };

export interface TextBenchmarkEvidence {
  name: string;
  area: string | null;
  metric: string;
  lowerIsBetter: boolean | null;
  raw: number | null;
  skill: number | null;
  combined: number | null;
  privateEquivalent: number | null;
  coverage: number | null;
  includedInIndex: boolean | null;
  note: string | null;
  tracks: { name: string; raw: number | null; headline: boolean | null }[];
}

export interface BenchmarkEvidence {
  engine: string;
  testedVersion: string;
  text?: {
    full: number;
    public: number;
    sameSkills: number;
    newDomains: number;
    areas: Record<string, number>;
    areaLabels: Record<string, string>;
    benchmarks: Record<string, TextBenchmarkEvidence>;
    calibrationError: number | null;
    medianLatencyMs: number | null;
    latencyNote: string;
  };
  vision?: {
    full: number;
    public: number;
    private: number;
    calibrationError: number | null;
    caveat: string | null;
    benchmarks: Record<string, { public: number | null; private: number | null }>;
  };
}

export interface IndexSnapshot {
  fetchedAt: string;
  textUpdatedAt: string;
  visionUpdatedAt: string;
  edition: string;
  entries: Map<string, BenchmarkEvidence>;
}

export interface ClassifierCapabilities {
  provider: string;
  id: string;
  name: string;
  default: boolean;
  input: string[];
  contextWindow: number;
  cost: ClassifierModel<string>["cost"];
  benchmarkMatch: "model-id" | "floating-alias" | "version-alias" | "unmatched";
  benchmark: BenchmarkEvidence | null;
}

export interface CapabilitiesReport {
  defaultModel: typeof DEFAULT_CLASSIFIER;
  source: string;
  edition: string | null;
  fetchedAt: string | null;
  textUpdatedAt: string | null;
  visionUpdatedAt: string | null;
  stale: boolean;
  refreshError: string | null;
  models: ClassifierCapabilities[];
  formatted: string;
}

function record(value: unknown, label: string): RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Invalid Decision Index ${label}`);
  }
  return value as RecordValue;
}

function rows(value: unknown, label: string): RecordValue[] {
  if (!Array.isArray(value)) throw new Error(`Invalid Decision Index ${label}`);
  return value.map((row) => record(row, label));
}

function number(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid Decision Index ${label}`);
  }
  return value;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function date(value: unknown): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new Error("Invalid Decision Index timestamp");
  }
  return value;
}

function label(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value.slice(0, 1000) : fallback;
}

/** Consume data only; never execute the Space's JavaScript or change API metadata. */
export function parseIndex(
  documents: Documents,
  fetchedAt = new Date().toISOString(),
): IndexSnapshot {
  const index = record(documents.index, "index");
  const overall = record(documents.v03, "v03");
  const vision = record(documents.vision, "vision");
  const jev = record(index.jev, "jev");
  const textRows = [jev, ...rows(index.models, "models")];
  const summaries = rows(overall.models, "overall models");
  const visionRows = rows(vision.entrants, "vision entrants");
  const areaLabels = new Map(rows(index.categories ?? [], "area labels").map((area) =>
    [label(area.id), label(area.label, label(area.id))],
  ));
  const catalog = record(index.benchmarks ?? {}, "benchmark catalog");
  const suite = record(index.suite ?? {}, "suite");
  const panels = record(suite.areas ?? {}, "area panels");
  const membership = new Map<string, string>();
  for (const [area, ids] of Object.entries(panels)) {
    if (!Array.isArray(ids)) throw new Error("Invalid Decision Index area panel");
    for (const id of ids) membership.set(String(id), area);
  }
  const notes = new Map(rows(suite.index_notes ?? [], "benchmark notes").map((note) =>
    [String(note.id), label(note.note)],
  ));
  const entries = new Map<string, BenchmarkEvidence>();
  for (const row of textRows) {
    const engine = label(row.engine);
    if (!engine) throw new Error("Decision Index model has no engine");
    const summary = summaries.find((item) => item.engine === engine);
    if (!summary) continue;
    const areas = Object.fromEntries(
      rows(row.categories, "categories").map((area) => [
        label(area.id),
        number(area.combined, "area score") * 100,
      ]),
    );
    const calibration = record(row.calibration ?? {}, "calibration");
    const latency = record(row.latency ?? {}, "latency");
    const benchmarks = Object.fromEntries(
      Object.entries(record(row.benchmarks ?? {}, "text benchmarks")).map(([id, value]) => {
        const result = record(value, "text benchmark");
        const info = record(catalog[id] ?? {}, "benchmark definition");
        return [id, {
          name: label(info.dataset, id),
          area: membership.get(id) ?? (label(info.group) || null),
          metric: label(info.metric, "unknown"),
          lowerIsBetter: typeof info.lower === "boolean" ? info.lower : null,
          raw: optionalNumber(result.raw),
          skill: optionalNumber(result.skill),
          combined: optionalNumber(result.combined),
          privateEquivalent: optionalNumber(result.private_eq),
          coverage: optionalNumber(result.coverage),
          includedInIndex: Object.hasOwn(suite, "areas") ? membership.has(id) : null,
          note: notes.get(id) ?? null,
          tracks: rows(result.tracks ?? [], "benchmark tracks").map((track) => ({
            name: label(track.track),
            raw: optionalNumber(track.raw ?? track.score),
            headline: typeof track.headline === "boolean" ? track.headline : null,
          })),
        } satisfies TextBenchmarkEvidence];
      }),
    );
    entries.set(engine, {
      engine,
      testedVersion: engine === "jev" ? label(jev.version, "unknown") : engine,
      text: {
        full: number(summary.v, "full score"),
        public: number(summary.pub, "public score"),
        sameSkills: number(summary.same_skills, "same-skills score"),
        newDomains: number(summary.new_domains, "new-domains score"),
        areas,
        areaLabels: Object.fromEntries(Object.keys(areas).map((id) =>
          [id, areaLabels.get(id) ?? id],
        )),
        benchmarks,
        calibrationError: optionalNumber(calibration.ece),
        medianLatencyMs: optionalNumber(latency.median),
        latencyNote: label(
          latency.note,
          "Lab/checkpoint measurement; not a hosted API latency guarantee.",
        ),
      },
    });
  }
  for (const row of visionRows) {
    const engine = label(row.engine);
    if (!engine) throw new Error("Decision Index vision model has no engine");
    const evidence = entries.get(engine) ?? { engine, testedVersion: engine };
    const calibration = record(row.cal ?? {}, "vision calibration");
    evidence.vision = {
      full: number(row.full, "vision full score"),
      public: number(row.pub, "vision public score"),
      private: number(row.priv, "vision private score"),
      calibrationError: optionalNumber(calibration.ece),
      caveat: typeof row.caveat === "string" ? label(row.caveat) : null,
      benchmarks: Object.fromEntries(
        Object.entries(record(row.bench ?? {}, "vision benchmarks")).map(([name, value]) => {
          const result = record(value, "vision benchmark");
          return [name, {
            public: optionalNumber(result.pub),
            private: optionalNumber(result.private),
          }];
        }),
      ),
    };
    entries.set(engine, evidence);
  }
  if (entries.size === 0) throw new Error("Decision Index has no scored models");
  return {
    fetchedAt: date(fetchedAt),
    textUpdatedAt: date(index.generated_utc),
    visionUpdatedAt: date(vision.generated_utc),
    edition: label(overall.label, "Decision Index"),
    entries,
  };
}

function benchmarkIdentity(model: ClassifierModel<string>): {
  engine: string;
  match: ClassifierCapabilities["benchmarkMatch"];
} {
  const ref = `${model.provider}/${model.id}`;
  if (
    ref === "typesafe/jev-latest" ||
    ref === "openrouter/~typesafe/jev-latest" ||
    ref === "cloudflare-workers-ai/typesafe/jev" ||
    ref === "vercel-ai-gateway/typesafe-ai/jev"
  ) {
    return { engine: "jev", match: "floating-alias" };
  }
  if (
    ref === "openrouter/typesafe/jev-1.13" ||
    ref === "opencode/jev-1.13" ||
    ref === "opencode/jev-1.13-free"
  ) {
    return { engine: "jev", match: "version-alias" };
  }
  if (ref === "cloudflare-workers-ai/@cf/cloudflare/clef") {
    return { engine: "clef", match: "model-id" };
  }
  if (ref === "cloudflare-workers-ai/@cf/cloudflare/clef-flash") {
    return { engine: "clef-flash", match: "model-id" };
  }
  return { engine: model.id, match: "model-id" };
}

function cell(value: string): string {
  return value.replace(/[|\r\n]/g, " ");
}

function score(value: number | null | undefined): string {
  return value == null ? "—" : value.toFixed(2);
}

export function formatCapabilities(report: Omit<CapabilitiesReport, "formatted">): string {
  const modelName = (model: ClassifierCapabilities): string => cell(
    report.models.some((other) => other.id === model.id && other.provider !== model.provider)
      ? `${model.provider}/${model.id}` : model.id,
  );
  const lines = [
    `Default classifier: ${DEFAULT_CLASSIFIER.provider}/${DEFAULT_CLASSIFIER.id}`,
    `Source: ${INDEX_URL}`,
    `Edition: ${report.edition ?? "unknown"}; text updated ${report.textUpdatedAt ?? "unknown"}; vision updated ${report.visionUpdatedAt ?? "unknown"}.`,
    `Cache: ${report.fetchedAt ?? "not loaded"}${report.stale ? " (stale)" : ""}`,
    "",
    "| Model | Input | Context tokens | Text score | Vision score | Input $/1M |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
    ...report.models.map((model) =>
      `| ${cell(`${model.provider}/${model.id}`)}${model.default ? " (default)" : ""} | ${model.input.join(", ")} | ${model.contextWindow} | ${score(model.benchmark?.text?.full)} | ${score(model.benchmark?.vision?.full)} | ${model.cost.input || "unpriced"} |`,
    ),
    "",
    "Scores are community benchmark evidence, not API capabilities. Higher scores are better; calibration error is lower-is-better. Missing results are unknown (—), not zero.",
    "Checkpoint latency is not comparable to hosted API latency. Floating aliases may differ from the tested version. Prices and input limits come from Pi's catalog.",
    "An ID match does not verify that a hosted API uses the tested checkpoint. Benchmark calibration does not establish thresholds for your task.",
  ];
  if (report.refreshError) lines.push(`Refresh failed: ${report.refreshError}`);
  const textModels = report.models.filter((model) => model.benchmark?.text);
  const areas = [...new Set(textModels.flatMap((model) =>
    Object.keys(model.benchmark!.text!.areas),
  ))];
  if (areas.length) {
    lines.push(
      "",
      "### Text categories (/100)",
      "",
      "Published combined category scores, not raw accuracy. Compare the category relevant to your task; the overall score can hide differences.",
      "",
      `| Category | ${report.models.map(modelName).join(" | ")} |`,
      `| --- | ${report.models.map(() => "---:").join(" | ")} |`,
      ...areas.map((area) => {
        const name = textModels.find((model) => model.benchmark?.text?.areaLabels[area])
          ?.benchmark?.text?.areaLabels[area] ?? area;
        return `| ${cell(name)} | ${report.models.map((model) =>
          score(model.benchmark?.text?.areas[area]),
        ).join(" | ")} |`;
      }),
    );
  }
  if (textModels.length) {
    lines.push(
      "",
      "### Text score components (/100)",
      "",
      "| Model | Public | Private: same skills | Private: new domains |",
      "| --- | ---: | ---: | ---: |",
      ...report.models.map((model) => {
        const text = model.benchmark?.text;
        return `| ${modelName(model)} | ${score(text?.public)} | ${score(text?.sameSkills)} | ${score(text?.newDomains)} |`;
      }),
    );
  }
  const visionRows = report.models.flatMap((model) =>
    Object.entries(model.benchmark?.vision?.benchmarks ?? {}).map(([name, result]) =>
      `| ${cell(name)} | ${modelName(model)} | ${score(result.public)} | ${score(result.private)} |`,
    ),
  );
  if (visionRows.length) {
    lines.push(
      "",
      "### Vision benchmarks (/100)",
      "",
      "Public and private results are separate; missing private tests stay unknown.",
      "",
      "| Benchmark | Model | Public | Private |",
      "| --- | --- | ---: | ---: |",
      ...visionRows,
    );
  }
  for (const model of report.models) {
    if (!model.benchmark) continue;
    const evidence = model.benchmark;
    lines.push(
      "",
      `${model.provider}/${model.id}: tested ${evidence.testedVersion}; match ${model.benchmarkMatch}.`,
    );
    if (evidence.text) {
      const text = evidence.text;
      lines.push(
        `Text calibration error: ${text.calibrationError ?? "unknown"}.`,
        `Benchmark median latency: ${text.medianLatencyMs ?? "unknown"} ms. ${text.latencyNote}`,
      );
    }
    if (evidence.vision) {
      lines.push(`Vision calibration error: ${evidence.vision.calibrationError ?? "unknown"}.`);
    }
    if (evidence.vision?.caveat) lines.push(evidence.vision.caveat);
  }
  return lines.join("\n");
}

/** Last-good persistent cache. A refresh is bounded and coalesced across callers. */
export class DecisionIndexCache {
  snapshot: IndexSnapshot | null = null;
  refreshError: string | null = null;
  private pending: Promise<void> | null = null;
  readonly path: string;
  private readonly requestFetch: typeof fetch;
  private readonly now: () => number;

  constructor(
    path: string,
    requestFetch: typeof fetch = (...args) => globalThis.fetch(...args),
    now: () => number = Date.now,
  ) {
    this.path = path;
    this.requestFetch = requestFetch;
    this.now = now;
  }

  get stale(): boolean {
    return !this.snapshot ||
      this.now() - Date.parse(this.snapshot.fetchedAt) >= MAX_AGE_MS;
  }

  async load(): Promise<void> {
    try {
      const bytes = await readFile(this.path);
      if (bytes.length > MAX_CACHE_BYTES) throw new Error("Decision Index cache is too large");
      const saved = record(JSON.parse(bytes.toString()), "cache");
      if (saved.version !== 1) throw new Error("Unsupported Decision Index cache");
      this.snapshot = parseIndex({
        index: saved.index, v03: saved.v03, vision: saved.vision,
      }, date(saved.fetchedAt));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.refreshError = error instanceof Error ? error.message : String(error);
      }
    }
  }

  refresh(signal?: AbortSignal): Promise<void> {
    if (this.pending) return this.pending;
    this.pending = this.fetchSnapshot(signal).finally(() => { this.pending = null; });
    return this.pending;
  }

  private async fetchSnapshot(signal?: AbortSignal): Promise<void> {
    const controller = new AbortController();
    const combined = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(15_000),
      ...(signal ? [signal] : []),
    ]);
    let temporary: string | undefined;
    try {
      const read = async (name: string): Promise<unknown> => {
        const response = await this.requestFetch(`${DATA_URL}/${name}.json`, {
          signal: combined,
          // These requests carry no provider credentials, prompts, or state.
        });
        if (!response.ok) throw new Error(`Decision Index HTTP ${response.status}`);
        let body = "";
        let size = 0;
        if (!response.body) throw new Error("Decision Index response is empty");
        const decoder = new TextDecoder();
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > MAX_BYTES) throw new Error("Decision Index response is too large");
          body += decoder.decode(chunk, { stream: true });
        }
        return JSON.parse(body + decoder.decode()) as unknown;
      };
      const [index, v03, vision] = await Promise.all([
        read("index"), read("v03"), read("vision"),
      ]);
      combined.throwIfAborted();
      const fetchedAt = new Date(this.now()).toISOString();
      const snapshot = parseIndex({ index, v03, vision }, fetchedAt);
      const saved = JSON.stringify({ version: 1, fetchedAt, index, v03, vision });
      if (Buffer.byteLength(saved) > MAX_CACHE_BYTES) {
        throw new Error("Decision Index cache is too large");
      }
      await mkdir(dirname(this.path), { recursive: true });
      temporary = `${this.path}.${randomUUID()}.tmp`;
      await writeFile(temporary, saved, { mode: 0o600, flag: "wx" });
      combined.throwIfAborted();
      await rename(temporary, this.path);
      this.snapshot = snapshot;
      this.refreshError = null;
    } catch (error) {
      controller.abort();
      this.refreshError = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      if (temporary) await rm(temporary, { force: true });
    }
  }

  report(models: readonly ClassifierModel<string>[]): CapabilitiesReport {
    const summary: Omit<CapabilitiesReport, "formatted"> = {
      defaultModel: DEFAULT_CLASSIFIER,
      source: INDEX_URL,
      edition: this.snapshot?.edition ?? null,
      fetchedAt: this.snapshot?.fetchedAt ?? null,
      textUpdatedAt: this.snapshot?.textUpdatedAt ?? null,
      visionUpdatedAt: this.snapshot?.visionUpdatedAt ?? null,
      stale: this.stale,
      refreshError: this.refreshError,
      models: models.map((model) => {
        const identity = benchmarkIdentity(model);
        let benchmark = this.snapshot?.entries.get(identity.engine) ?? null;
        // A versioned alias is only valid for the version the index actually tested.
        if (identity.match === "version-alias" &&
          !benchmark?.testedVersion.startsWith("jev-1.13.")) benchmark = null;
        return {
          provider: model.provider,
          id: model.id,
          name: model.name,
          default: model.provider === DEFAULT_CLASSIFIER.provider &&
            model.id === DEFAULT_CLASSIFIER.id,
          input: [...model.input],
          contextWindow: model.contextWindow,
          cost: { ...model.cost },
          benchmarkMatch: benchmark ? identity.match : "unmatched",
          benchmark,
        };
      }),
    };
    return { ...summary, formatted: formatCapabilities(summary) };
  }
}
