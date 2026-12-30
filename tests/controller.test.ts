import { describe, expect, it } from "vitest";
import { SubtileRendererController, type RendererMessage, type RendererResponse } from "../src";

interface PostedMessage {
  readonly message: RendererMessage;
  readonly transfer: readonly Transferable[];
}

type FakeWorkerListener = (event: MessageEvent<RendererResponse>) => void;

class FakeWorker {
  readonly posted: PostedMessage[] = [];
  readonly #listeners = new Set<FakeWorkerListener>();
  terminated = false;

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    if (type === "message" && typeof listener === "function") {
      this.#listeners.add(listener);
    }
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    if (type === "message" && typeof listener === "function") {
      this.#listeners.delete(listener);
    }
  }

  postMessage(message: RendererMessage, transfer: readonly Transferable[] = []): void {
    this.posted.push({ message, transfer });
    queueMicrotask(() => {
      this.dispatch(responseFor(message));
    });
  }

  terminate(): void {
    this.terminated = true;
  }

  dispatch(response: RendererResponse): void {
    const event = { data: response } as MessageEvent<RendererResponse>;

    for (const listener of this.#listeners) {
      listener(event);
    }
  }
}

class OneShotErrorWorker extends FakeWorker {
  #sentError = false;

  override postMessage(message: RendererMessage, transfer: readonly Transferable[] = []): void {
    if (this.#sentError) {
      super.postMessage(message, transfer);
      return;
    }

    this.#sentError = true;
    this.posted.push({ message, transfer });
    queueMicrotask(() => {
      this.dispatch({ type: "error", id: message.id, message: "bad renderer input", recoverable: true });
    });
  }
}

class FatalErrorWorker extends FakeWorker {
  override postMessage(message: RendererMessage, transfer: readonly Transferable[] = []): void {
    this.posted.push({ message, transfer });
    queueMicrotask(() => {
      this.dispatch({ type: "error", id: message.id, message: "worker failed", recoverable: false });
    });
  }
}

class ThrowingWorker extends FakeWorker {
  override postMessage(): void {
    throw new Error("structured clone failed");
  }
}

class TransferableCanvasStub {
  width = 0;
  height = 0;
  transferCount = 0;
  contextCount = 0;

  transferControlToOffscreen(): OffscreenCanvas {
    this.transferCount += 1;
    return {} as OffscreenCanvas;
  }

  getContext(contextId: string): ImageBitmapRenderingContext | null {
    this.contextCount += 1;
    return contextId === "bitmaprenderer" ? ({} as ImageBitmapRenderingContext) : null;
  }
}

describe("renderer controller dynamic api", () => {
  it("serializes font, event, style, and render option commands", async () => {
    const worker = new FakeWorker();
    const controller = new SubtileRendererController({ worker: worker as unknown as Worker, outputCanvas: {} as HTMLCanvasElement });
    const fontData = new Uint8Array([1, 2, 3]).buffer;

    await controller.addFonts([{ name: "Noto Sans", data: fontData }]);
    await controller.setDefaultFont("Noto Sans");
    const eventIndex = await controller.createEvent({ startMs: 1000, durationMs: 500, text: "live" });
    await controller.setEvent(eventIndex, { text: "changed" });
    const events = await controller.getEvents();
    const styleIndex = await controller.createStyle({ name: "Alt", fontFamily: "Noto Sans", fontSize: 36 });
    await controller.updateStyle(styleIndex, { primaryColor: 0x00ffffff, outline: 2 });
    const styles = await controller.listStyles();
    await controller.setStyleOverrideByIndex(styleIndex);
    await controller.clearStyleOverride();
    await controller.setRenderOptions({ margins: { top: 1, bottom: 2, left: 3, right: 4 }, fontScale: 1.1 });
    const offset = await controller.stepSub(12, 1);

    expect(eventIndex).toBe(9);
    expect(styleIndex).toBe(4);
    expect(events[0]?.text).toBe("from worker");
    expect(styles[0]?.fontFamily).toBe("Noto Sans");
    expect(offset).toBe(1.25);
    expect(worker.posted.map(({ message }) => message.type)).toEqual([
      "add-fonts",
      "set-default-font",
      "create-event",
      "set-event",
      "get-events",
      "create-style",
      "set-style",
      "get-styles",
      "set-style-override",
      "clear-style-override",
      "set-render-options",
      "step-sub",
    ]);
    expect(worker.posted[0]?.transfer).toEqual([fontData]);
  });

  it("encodes text payload helpers into transferable ArrayBuffers", async () => {
    const worker = new FakeWorker();
    const controller = new SubtileRendererController({ worker: worker as unknown as Worker, outputCanvas: {} as HTMLCanvasElement });

    await controller.processDataText("Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,hello");

    const posted = worker.posted[0];
    expect(posted?.message.type).toBe("process-data");

    if (posted?.message.type !== "process-data") {
      throw new Error("expected process-data message");
    }

    expect(new TextDecoder().decode(posted.message.data)).toContain("Dialogue");
    expect(posted.transfer).toEqual([posted.message.data]);
  });

  it("rejects recoverable worker errors without poisoning later requests", async () => {
    const worker = new OneShotErrorWorker();
    const controller = new SubtileRendererController({ worker: worker as unknown as Worker, outputCanvas: {} as HTMLCanvasElement });

    await expect(controller.setDefaultFont("Broken")).rejects.toThrow("bad renderer input");
    await controller.setDefaultFont("Noto Sans");

    expect(worker.posted.map(({ message }) => message.type)).toEqual(["set-default-font", "set-default-font"]);
  });

  it("keeps fatal worker errors sticky for deterministic api misuse failures", async () => {
    const worker = new FatalErrorWorker();
    const controller = new SubtileRendererController({ worker: worker as unknown as Worker, outputCanvas: {} as HTMLCanvasElement });

    await expect(controller.setDefaultFont("Broken")).rejects.toThrow("worker failed");
    await expect(controller.setDefaultFont("Noto Sans")).rejects.toThrow("worker failed");
  });

  it("rejects postMessage failures and clears the pending request", async () => {
    const worker = new ThrowingWorker();
    const controller = new SubtileRendererController({ worker: worker as unknown as Worker, outputCanvas: {} as HTMLCanvasElement });

    await expect(controller.setDefaultFont("Noto Sans")).rejects.toThrow("structured clone failed");
    await expect(controller.setDefaultFont("Noto Sans")).rejects.toThrow("structured clone failed");
  });

  it("can force bitmap presentation so demo canvases remain reusable", async () => {
    const previousOffscreenCanvas = globalThis.OffscreenCanvas;
    class OffscreenCanvasStub {
      constructor(
        readonly width: number,
        readonly height: number,
      ) {}
    }
    Object.defineProperty(globalThis, "OffscreenCanvas", { configurable: true, writable: true, value: OffscreenCanvasStub });
    const worker = new FakeWorker();
    const canvas = new TransferableCanvasStub();
    const controller = new SubtileRendererController({ worker: worker as unknown as Worker, outputCanvas: canvas as unknown as HTMLCanvasElement });

    try {
      await controller.init({
        wasmModuleUrl: "/artifacts/subtile-libass.js",
        width: 640,
        height: 360,
        storageWidth: 640,
        storageHeight: 360,
        presentationMode: "bitmap",
      });
    } finally {
      Object.defineProperty(globalThis, "OffscreenCanvas", { configurable: true, writable: true, value: previousOffscreenCanvas });
    }

    expect(controller.presentationMode).toBe("bitmap");
    expect(canvas.transferCount).toBe(0);
    expect(canvas.contextCount).toBe(1);
  });
});

function responseFor(message: RendererMessage): RendererResponse {
  switch (message.type) {
    case "create-event":
      return { type: "index", id: message.id, command: message.type, index: 9 };
    case "get-events":
      return {
        type: "events",
        id: message.id,
        events: [
          {
            startMs: 1000,
            durationMs: 500,
            readOrder: 0,
            layer: 0,
            styleIndex: 0,
            marginLeft: 0,
            marginRight: 0,
            marginVertical: 0,
            name: "",
            effect: "",
            text: "from worker",
          },
        ],
      };
    case "create-style":
      return { type: "index", id: message.id, command: message.type, index: 4 };
    case "get-styles":
      return {
        type: "styles",
        id: message.id,
        styles: [
          {
            name: "Alt",
            fontFamily: "Noto Sans",
            fontSize: 36,
            primaryColor: 0x00ffffff,
            secondaryColor: 0,
            outlineColor: 0,
            backColor: 0,
            bold: 0,
            italic: 0,
            underline: 0,
            strikeOut: 0,
            scaleX: 100,
            scaleY: 100,
            spacing: 0,
            angle: 0,
            borderStyle: 1,
            outline: 2,
            shadow: 0,
            alignment: 2,
            marginLeft: 0,
            marginRight: 0,
            marginVertical: 0,
            encoding: 1,
            treatFontNameAsPattern: 0,
            blur: 0,
            justify: 0,
          },
        ],
      };
    case "init":
      return { type: "ready", id: message.id, threadCount: 1, backend: "webgl2", wasmVariant: "simd-mt", hasFrameAtlas: true };
    case "step-sub":
      return { type: "step-sub", id: message.id, offsetSeconds: 1.25 };
    default:
      return { type: "ack", id: message.id, command: message.type };
  }
}
