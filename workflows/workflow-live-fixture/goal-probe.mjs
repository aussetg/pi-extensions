export const PROBE_LABEL = "goal-baseline";

export function uniqueFiniteNumbers(values) {
  const unique = new Set();
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) {
      unique.add(value);
    }
  }
  return [...unique];
}
