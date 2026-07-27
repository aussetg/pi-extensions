/**
 * Run a finite catalog scan without creating one promise per catalog entry.
 * Results retain input order so reconciliation evidence stays deterministic.
 */
export async function mapWithBoundedConcurrency<Input, Output>(
  input: readonly Input[],
  maximumConcurrency: number,
  operation: (value: Input, index: number) => Promise<Output>,
): Promise<Output[]> {
  if (!Number.isSafeInteger(maximumConcurrency)
    || maximumConcurrency < 1) {
    throw new TypeError("Invalid maximum reconciliation concurrency");
  }
  if (input.length === 0) return [];

  const output = new Array<Output>(input.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = nextIndex;
      if (index >= input.length) return;
      nextIndex++;
      output[index] = await operation(input[index]!, index);
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(maximumConcurrency, input.length) },
      worker,
    ),
  );
  return output;
}
