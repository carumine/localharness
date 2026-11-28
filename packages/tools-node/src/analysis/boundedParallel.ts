/** Map concurrently while preserving input order and a hard worker bound. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  action: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error("concurrency must be a positive integer");
  }
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await action(items[index]!, index);
    }
  };
  const workerCount = Math.min(concurrency, items.length);
  const settled = await Promise.allSettled(
    Array.from({ length: workerCount }, () => worker()),
  );
  const failed = settled.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failed) throw failed.reason;
  return results;
}
