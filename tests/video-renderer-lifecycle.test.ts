import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SubtileVideoRenderer, type RendererMessage, type SubtileVideoRendererOptions } from "../src";

class FakeWorker extends EventTarget {
  readonly messages: RendererMessage[] = [];
  failInit = false;
  stuck = false;
  terminated = false;
  missing: { family: string; codepoint: number; bold: number; italic: number; stage: number }[] = [];

  postMessage(message: RendererMessage): void {
    this.messages.push(message);
    if (this.stuck && message.type === "render") {
      return;
    }
    queueMicrotask(() => {
      const missingFonts = this.missing;
      this.missing = [];
      this.dispatchEvent(new MessageEvent("message", { data: this.reply(message, missingFonts) }));
    });
  }

  terminate(): void {
    this.terminated = true;
  }

  of<T extends RendererMessage["type"]>(type: T): Extract<RendererMessage, { type: T }>[] {
    return this.messages.filter((message): message is Extract<RendererMessage, { type: T }> => message.type === type);
  }

  private reply(message: RendererMessage, missingFonts: FakeWorker["missing"]): unknown {
    const { id } = message;
    if (message.type === "init") {
      return this.failInit
        ? { type: "error", id, message: "no wasm", recoverable: false }
        : { type: "ready", id, threadCount: 1, backend: "webgl2", wasmVariant: "simd-st", hasFrameAtlas: false };
    }
    if (message.type === "render") {
      return {
        type: "frame-skipped",
        id,
        mediaTimeSeconds: message.mediaTimeSeconds,
        changed: 0,
        imageCount: 0,
        renderDurationMs: 0,
        uploadMode: "copy",
        ...(missingFonts.length > 0 ? { missingFonts } : {}),
      };
    }
    return { type: "ack", id, command: message.type };
  }
}

class FakeVideo extends EventTarget {
  videoWidth = 0;
  videoHeight = 0;
  currentTime = 0;
  paused = true;
  offsetLeft = 0;
  offsetTop = 0;
  clientHeight = 360;
  measured = 0;
  frame: ((now: number, metadata: { mediaTime: number; width: number; height: number }) => void) | undefined;

  get clientWidth(): number {
    this.measured += 1;
    return 640;
  }

  getBoundingClientRect(): { width: number; height: number } {
    return { width: 640, height: 360 };
  }

  requestVideoFrameCallback(callback: NonNullable<FakeVideo["frame"]>): number {
    this.frame = callback;
    return 1;
  }

  cancelVideoFrameCallback(): void {
    this.frame = undefined;
  }

  present(mediaTime: number, width = 1920, height = 1080): void {
    this.frame?.(performance.now(), { mediaTime, width, height });
  }
}

function fakeCanvas(): HTMLCanvasElement {
  return {
    style: {},
    width: 0,
    height: 0,
    clientWidth: 640,
    clientHeight: 360,
    offsetLeft: 0,
    offsetTop: 0,
    getBoundingClientRect: () => ({ width: 640, height: 360 }),
    transferControlToOffscreen: () => ({}),
  } as unknown as HTMLCanvasElement;
}

async function createRenderer(options: Partial<SubtileVideoRendererOptions> & { video?: HTMLVideoElement }) {
  const worker = new FakeWorker();
  const renderer = await SubtileVideoRenderer.create({
    outputCanvas: fakeCanvas(),
    wasmModuleUrl: "http://localhost/subtile-libass.js",
    worker: worker as unknown as Worker,
    ...options,
  });
  return { worker, renderer };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("video renderer lifecycle", () => {
  beforeEach(() => {
    vi.stubGlobal("OffscreenCanvas", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("starts before the video has metadata and picks up its size later", async () => {
    const video = new FakeVideo();
    const { worker } = await createRenderer({ video: video as unknown as HTMLVideoElement });
    expect(worker.of("init")).toHaveLength(1);

    video.videoWidth = 1920;
    video.videoHeight = 1080;
    video.dispatchEvent(new Event("loadedmetadata"));
    await settle();

    expect(worker.of("resize").at(-1)).toMatchObject({ width: 640, height: 360, storageWidth: 1920, storageHeight: 1080 });
    expect(worker.of("render").at(-1)?.force).toBe(true);
  });

  it("repaints at a requested size while paused and returns to the display size", async () => {
    const video = new FakeVideo();
    video.videoWidth = 1920;
    video.videoHeight = 1080;
    video.currentTime = 12;
    const { worker, renderer } = await createRenderer({ video: video as unknown as HTMLVideoElement });

    await renderer.resize({ width: 1920, height: 1080 });
    expect(worker.of("resize").at(-1)).toMatchObject({ width: 1920, height: 1080 });
    expect(worker.of("render").at(-1)).toMatchObject({ mediaTimeSeconds: 12, force: true });

    await renderer.resize();
    expect(worker.of("resize").at(-1)).toMatchObject({ width: 640, height: 360 });
    expect(worker.of("render").at(-1)?.force).toBe(true);
  });

  it("does not measure the page again for ordinary frames", async () => {
    const video = new FakeVideo();
    video.videoWidth = 1920;
    video.videoHeight = 1080;
    const { worker } = await createRenderer({ video: video as unknown as HTMLVideoElement });
    video.present(1);
    await settle();
    const measured = video.measured;

    for (let frame = 0; frame < 5; frame += 1) {
      video.present(1 + frame / 24);
      await settle();
    }

    expect(worker.of("render").length).toBeGreaterThanOrEqual(6);
    expect(video.measured).toBe(measured);

    video.present(2, 1280, 720);
    await settle();
    expect(video.measured).toBeGreaterThan(measured);
    expect(worker.of("resize").at(-1)).toMatchObject({ storageWidth: 1280, storageHeight: 720 });
  });

  it("keeps a forced repaint when a later frame replaces it in the queue", async () => {
    const video = new FakeVideo();
    video.videoWidth = 1920;
    video.videoHeight = 1080;
    const { worker, renderer } = await createRenderer({ video: video as unknown as HTMLVideoElement });
    await renderer.repaint();
    worker.messages.length = 0;

    void renderer.repaint();
    void renderer.repaint(true);
    video.present(3);
    await settle();

    expect(worker.of("render").map(({ mediaTimeSeconds, force }) => [mediaTimeSeconds, force])).toEqual([
      [0, false],
      [3, true],
    ]);
  });

  it("applies a changed time offset right away, also below zero", async () => {
    const video = new FakeVideo();
    video.currentTime = 1;
    const { worker, renderer } = await createRenderer({ video: video as unknown as HTMLVideoElement });

    renderer.timeOffsetSeconds = -2.5;
    await settle();

    expect(worker.of("render").at(-1)?.mediaTimeSeconds).toBe(-1.5);
  });

  it("renders for a canvas without a video element", async () => {
    const { worker, renderer } = await createRenderer({});
    await renderer.renderAt(4, { width: 1280, height: 720, force: true });

    expect(worker.of("resize").at(-1)).toMatchObject({ width: 640, height: 360, storageWidth: 1280, storageHeight: 720 });
    expect(worker.of("render").at(-1)).toMatchObject({ mediaTimeSeconds: 4, force: true });
    expect(renderer.outputCanvas.style.width).toBeUndefined();
  });

  it("asks for each missing font face once and repaints with it", async () => {
    const resolveFont = vi.fn(() => Promise.resolve(new ArrayBuffer(4)));
    const { worker, renderer } = await createRenderer({ resolveFont });
    const missing = { family: "Fansub", codepoint: 65, bold: 1, italic: 0, stage: 0 };

    worker.missing = [missing];
    await renderer.renderAt(1);
    await settle();
    worker.missing = [missing];
    await renderer.renderAt(2);
    await settle();

    expect(resolveFont).toHaveBeenCalledTimes(1);
    expect(worker.of("add-fonts")).toHaveLength(1);
    expect(worker.of("add-fonts")[0]?.fonts[0]?.name).toBe("Fansub");
    expect(worker.of("render").some(({ mediaTimeSeconds, force }) => mediaTimeSeconds === 1 && force === true)).toBe(true);
  });

  it("reports a frame that never finishes", async () => {
    vi.useFakeTimers();
    try {
      const onError = vi.fn();
      const { worker, renderer } = await createRenderer({ onError });
      await renderer.renderAt(1);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(onError).not.toHaveBeenCalled();

      worker.stuck = true;
      void renderer.renderAt(2);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(onError).toHaveBeenCalledOnce();
      expect(onError.mock.calls[0]?.[0]).toMatchObject({ message: "subtitle frame at 2.000s has not finished after 10s" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends the worker when the renderer cannot start", async () => {
    const worker = new FakeWorker();
    worker.failInit = true;

    await expect(createRenderer({ worker: worker as unknown as Worker })).rejects.toThrow("no wasm");
    expect(worker.terminated).toBe(true);
  });
});
