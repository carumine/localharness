import { describe, expect, it } from "vitest";
import { mapWithConcurrency } from "../src/analysis/boundedParallel.js";

describe("mapWithConcurrency", () => {
  it("keeps result order while respecting the worker cap", async () => {
    let active = 0;
    let peak = 0;
    const result = await mapWithConcurrency([30, 5, 20, 1, 10], 3, async (delay) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, delay));
      active -= 1;
      return delay * 2;
    });
    expect(result).toEqual([60, 10, 40, 2, 20]);
    expect(peak).toBe(3);
  });

  it("rejects invalid bounds and handles an empty input", async () => {
    await expect(mapWithConcurrency([], 2, async () => 1)).resolves.toEqual([]);
    await expect(mapWithConcurrency([1], 0, async (value) => value)).rejects.toThrow(
      "positive integer",
    );
  });

  it("settles every worker before propagating an error", async () => {
    const completed: number[] = [];
    await expect(
      mapWithConcurrency([1, 2, 3], 3, async (value) => {
        await new Promise((resolve) => setTimeout(resolve, value === 1 ? 1 : 20));
        if (value === 1) throw new Error("read failed");
        completed.push(value);
        return value;
      }),
    ).rejects.toThrow("read failed");
    expect(completed.sort()).toEqual([2, 3]);
  });
});
