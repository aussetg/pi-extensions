import ignore from "ignore";

export const MAXIMUM_IGNORE_POLICY_BYTES = 1024 * 1024;
const MAXIMUM_RULE_FILES = 4096;
const MAXIMUM_TRACKED_PATHS = 100_000;

/** Launch-time Git policy, never reread from W, P or the live project. Bases
 * and the project prefix are repository-relative; tracked names are project-relative. */
export interface ProjectIgnorePolicy {
  readonly format: "pi-workflow-project-ignore";
  readonly prefix: string;
  readonly ignoreCase: boolean;
  readonly tracked: readonly string[];
  readonly sources: readonly { readonly base: string; readonly content: string }[];
}

export const bytewise = (left: string, right: string) => Buffer.compare(Buffer.from(left), Buffer.from(right));

function relative(value: unknown, empty = false): value is string {
  return typeof value === "string" && (empty && value === "" || value.length > 0
    && Buffer.byteLength(value) <= 4096 && !/[\u0000-\u001f\u007f\\\ud800-\udfff]/u.test(value)
    && value.split("/").every(part => part && part !== "." && part !== ".."));
}
const keys = (value: object, expected: string) => Object.keys(value).sort().join(",") === expected;

/** Exact, bounded policy data. Older path-list-only admissions must be rebuilt. */
export function parseProjectIgnorePolicy(value: unknown): ProjectIgnorePolicy | null {
  if (value === null) return null;
  const bad = () => new Error("Workflow project ignore policy is malformed or exceeds its bounds");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw bad();
  const policy = value as ProjectIgnorePolicy;
  if (!keys(policy, "format,ignoreCase,prefix,sources,tracked")
    || policy.format !== "pi-workflow-project-ignore" || !relative(policy.prefix, true)
    || typeof policy.ignoreCase !== "boolean" || !Array.isArray(policy.tracked)
    || policy.tracked.length > MAXIMUM_TRACKED_PATHS || !Array.isArray(policy.sources)
    || policy.sources.length > MAXIMUM_RULE_FILES) throw bad();
  let bytes = 0;
  for (const [index, name] of policy.tracked.entries()) {
    if (!relative(name) || index > 0 && bytewise(policy.tracked[index - 1]!, name) >= 0) throw bad();
  }
  for (const source of policy.sources) {
    if (!source || typeof source !== "object" || !keys(source, "base,content")
      || !relative(source.base, true) || typeof source.content !== "string"
      || /[\0\ud800-\udfff]/u.test(source.content)
      || (bytes += Buffer.byteLength(source.content)) > MAXIMUM_IGNORE_POLICY_BYTES) throw bad();
  }
  return Object.freeze({
    format: policy.format, prefix: policy.prefix, ignoreCase: policy.ignoreCase,
    tracked: Object.freeze([...policy.tracked]),
    sources: Object.freeze(policy.sources.map(source => Object.freeze({ base: source.base, content: source.content }))),
  });
}

/** Rebase a nested file's rules without changing their basename/anchored
 * meaning. One combined matcher preserves parent exclusion and negation
 * across global, info/exclude and successively deeper .gitignore files. */
function rebase(content: string, base: string): string[] {
  const prefix = base.replace(/[[*?]/gu, "\\$&");
  return content.replace(/^\uFEFF/u, "").split(/\r?\n/u).flatMap(raw => {
    // Git trims unescaped trailing spaces, but keeps an escaped final space.
    let end = raw.length;
    while (end && raw[end - 1] === " ") {
      let slash = end - 2;
      while (slash >= 0 && raw[slash] === "\\") slash--;
      if ((end - 2 - slash) % 2) break;
      end--;
    }
    let rule = raw.slice(0, end);
    if (!rule || rule.startsWith("#") || rule === "/") return [];
    const negative = rule.startsWith("!") ? "!" : "";
    if (negative) rule = rule.slice(1);
    if (!rule) return [];
    if (!base) return [`${negative}${rule}`];
    const anchored = rule.startsWith("/") || rule.replace(/\/$/u, "").includes("/");
    return [`${negative}/${prefix}/${anchored ? "" : "**/"}${rule.replace(/^\//u, "")}`];
  });
}

const matchers = new WeakMap<ProjectIgnorePolicy, (name: string, directory: boolean) => boolean>();

/** Tracked files and their directory ancestors stay visible even when their
 * names match a rule. New siblings still obey the captured rules. */
export function projectIgnoreMatcher(policy: ProjectIgnorePolicy): (name: string, directory: boolean) => boolean {
  const cached = matchers.get(policy);
  if (cached) return cached;
  const matcher = ignore({ ignoreCase: policy.ignoreCase });
  for (const source of policy.sources) matcher.add(rebase(source.content, source.base));
  const tracked = new Set<string>();
  for (const name of policy.tracked) {
    const parts = name.split("/");
    for (let count = 1; count <= parts.length; count++) tracked.add(parts.slice(0, count).join("/"));
  }
  const test = (name: string, directory: boolean) => !tracked.has(name)
    && matcher.ignores(`${policy.prefix ? `${policy.prefix}/` : ""}${name}${directory ? "/" : ""}`);
  matchers.set(policy, test);
  return test;
}
