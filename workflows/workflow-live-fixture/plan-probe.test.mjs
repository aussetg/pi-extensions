import assert from "node:assert/strict";
import test from "node:test";
import { summarizeFiniteNumbers } from "./plan-probe.mjs";

const validCases = [
  {
    name: "empty input",
    input: [],
    expected: { count: 0, sum: 0, min: null, max: null },
  },
  {
    name: "ordinary mixed positive and negative values",
    input: [4, -3, 2, -1],
    expected: { count: 4, sum: 2, min: -3, max: 4 },
  },
  {
    name: "negative values",
    input: [-8, -2, -5],
    expected: { count: 3, sum: -15, min: -8, max: -2 },
  },
  {
    name: "duplicate values",
    input: [3, 3, -1, -1, 3],
    expected: { count: 5, sum: 7, min: -1, max: 3 },
  },
  {
    name: "zero values",
    input: [-2, 0, 0, 5],
    expected: { count: 4, sum: 3, min: -2, max: 5 },
  },
  {
    name: "frozen input",
    input: Object.freeze([7, -4, 0, 7]),
    expected: { count: 4, sum: 10, min: -4, max: 7 },
    unchanged: [7, -4, 0, 7],
  },
];

for (const { name, input, expected, unchanged } of validCases) {
  test(`summarizeFiniteNumbers handles ${name}`, () => {
    const result = summarizeFiniteNumbers(input);

    assert.deepEqual(result, expected);
    if (unchanged) assert.deepEqual(input, unchanged);
  });
}

const invalidCases = [
  { name: "a non-number element", value: "3" },
  { name: "NaN", value: NaN },
  { name: "Infinity", value: Infinity },
  { name: "negative Infinity", value: -Infinity },
];

for (const { name, value } of invalidCases) {
  test(`summarizeFiniteNumbers rejects ${name}`, () => {
    assert.throws(() => summarizeFiniteNumbers([value]), TypeError);
  });
}
