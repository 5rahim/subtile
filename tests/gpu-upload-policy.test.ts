import { describe, expect, it } from "vitest";
import { shouldRefreshHeapView, shouldUseDirectHeapUpload } from "../src";

describe("gpu upload policy", () => {
  it("keeps direct uploads enabled on chrome-family browsers", () => {
    expect(shouldUseDirectHeapUpload("auto", "Mozilla/5.0 Chrome/148.0.0.0 Safari/537.36")).toBe(true);
  });

  it("disables direct uploads on firefox", () => {
    expect(shouldUseDirectHeapUpload("auto", "Mozilla/5.0 Firefox/139.0")).toBe(false);
  });

  it("refreshes the heap view on threaded chrome renders", () => {
    expect(shouldRefreshHeapView(6, "Mozilla/5.0 Chrome/148.0.0.0 Safari/537.36", false)).toBe(true);
  });

  it("keeps firefox on a stable cached heap view", () => {
    expect(shouldRefreshHeapView(1, "Mozilla/5.0 Firefox/139.0", true)).toBe(false);
  });
});