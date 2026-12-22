export const PROBE_LABEL = "plan-baseline";

export function summarizeFiniteNumbers(values) {
  if (!Array.isArray(values)) {
    throw new TypeError("values must be an array");
  }

  let sum = 0;
  let min = null;
  let max = null;

  for (const value of values) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new TypeError("values must contain only finite numbers");
    }

    sum += value;
    if (min === null || value < min) min = value;
    if (max === null || value > max) max = value;
  }

  return { count: values.length, sum, min, max };
}
