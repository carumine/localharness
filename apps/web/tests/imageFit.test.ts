import { describe, expect, it } from "vitest";
import { fitImage, MAX_IMAGE_EDGE, MAX_IMAGE_PIXELS } from "../src/page/composer/imageFit.js";

describe("the size a picked image is sent at", () => {
  it("brings a phone photo down to the pixels a vision model actually uses", () => {
    // A real phone photo: 1208×1600 is 1.93 MP, almost twice the budget.
    const size = fitImage(1208, 1600);
    expect(size.width * size.height).toBeLessThanOrEqual(MAX_IMAGE_PIXELS * 1.01);
    expect(size.width / size.height).toBeCloseTo(1208 / 1600, 2);
    expect(size).toEqual({ width: 870, height: 1153 });
  });

  it("still caps the longest edge of a long, thin image inside the budget", () => {
    const size = fitImage(400, 3000);
    expect(size.height).toBe(MAX_IMAGE_EDGE);
    expect(size.width).toBe(213);
  });

  it("never enlarges a small image", () => {
    expect(fitImage(64, 48)).toEqual({ width: 64, height: 48 });
  });

  it("shrinks further on a retry", () => {
    const first = fitImage(1208, 1600);
    const retry = fitImage(1208, 1600, 0.8);
    expect(retry.width).toBe(Math.round(first.width * 0.8));
  });
});
