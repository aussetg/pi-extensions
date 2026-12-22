import assert from "node:assert/strict";
import test from "node:test";
import { uniqueFiniteNumbers } from "./goal-probe.mjs";

test("uniqueFiniteNumbers handles empty input", () => {
  const input = [];
  const result = uniqueFiniteNumbers(input);

  assert.deepEqual(result, []);
  assert.notStrictEqual(result, input);
});

test("uniqueFiniteNumbers deduplicates in first-seen order", () => {
  assert.deepEqual(uniqueFiniteNumbers([4, 2, 4, 1, 2, 4]), [4, 2, 1]);
});

test("uniqueFiniteNumbers keeps negatives and treats zero values as equal", () => {
  const result = uniqueFiniteNumbers([-3, 0, -0, 2, -3]);

  assert.deepEqual(result, [-3, 0, 2]);
  assert.equal(Object.is(result[1], 0), true);
});

test("uniqueFiniteNumbers discards non-finite numbers and non-number values", () => {
  assert.deepEqual(
    uniqueFiniteNumbers([NaN, Infinity, -Infinity, "3", null, undefined, true, 7]),
    [7],
  );
});

test("uniqueFiniteNumbers does not mutate a frozen input array", () => {
  const input = Object.freeze([5, 5, -2, NaN]);
  const result = uniqueFiniteNumbers(input);

  assert.deepEqual(result, [5, -2]);
  assert.notStrictEqual(result, input);
  assert.deepEqual(input, [5, 5, -2, NaN]);
});
