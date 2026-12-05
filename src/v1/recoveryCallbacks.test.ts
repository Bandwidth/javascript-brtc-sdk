import { callApp, RecoveryCallbacks } from "./recoveryCallbacks";
import { MediaType, RtcStream } from "../types";

const stream = (id: string) => ({ id }) as unknown as MediaStream;
const announcement = (id: string): RtcStream => ({ mediaTypes: [MediaType.AUDIO], mediaStream: stream(id) });

describe("RecoveryCallbacks", () => {
  let disconnects: number;
  let callbacks: RecoveryCallbacks;

  beforeEach(() => {
    disconnects = 0;
    callbacks = new RecoveryCallbacks(() => disconnects);
  });

  test("take() returns the held announcements in arrival order and the ended streams, and starts over empty", () => {
    callbacks.hold("b", announcement("b"));
    callbacks.hold("a", announcement("a"));
    callbacks.streamEnded(stream("x"));

    const { held, ended } = callbacks.take();

    expect([...held.keys()]).toEqual(["b", "a"]);
    expect(ended.map((s) => s.id)).toEqual(["x"]);
    const again = callbacks.take();
    expect(again.held.size).toBe(0);
    expect(again.ended).toEqual([]);
  });

  test("dropHeld() reports whether an announcement was held, and drops it", () => {
    callbacks.hold("a", announcement("a"));

    expect(callbacks.dropHeld("a")).toBe(true);
    expect(callbacks.dropHeld("a")).toBe(false);
    expect(callbacks.take().held.size).toBe(0);
  });

  test("dropAllHeld() returns the held stream ids and drops them; ended streams stay", () => {
    callbacks.hold("a", announcement("a"));
    callbacks.hold("b", announcement("b"));
    callbacks.streamEnded(stream("x"));

    expect(callbacks.dropAllHeld()).toEqual(["a", "b"]);
    const { held, ended } = callbacks.take();
    expect(held.size).toBe(0);
    expect(ended.map((s) => s.id)).toEqual(["x"]);
  });

  test("clear() forgets everything waiting, and leaves what an earlier take() returned alone", () => {
    callbacks.hold("a", announcement("a"));
    const taken = callbacks.take();
    callbacks.hold("b", announcement("b"));
    callbacks.streamEnded(stream("x"));

    callbacks.clear();

    expect([...taken.held.keys()]).toEqual(["a"]);
    const { held, ended } = callbacks.take();
    expect(held.size).toBe(0);
    expect(ended).toEqual([]);
  });

  test("a batch stops once disconnect() is called after it started, and not for one called before", () => {
    disconnects = 3;
    const batch = callbacks.batch();
    expect(batch.stopped).toBe(false);

    disconnects++;

    expect(batch.stopped).toBe(true);
    expect(callbacks.batch().stopped).toBe(false);
  });

  test("a batch's call() runs the callback with its arguments, and a throwing callback does not throw out of it", () => {
    const batch = callbacks.batch();
    const received: string[] = [];

    batch.call("onStreamAvailable", (event: RtcStream) => received.push(event.mediaStream!.id), announcement("a"));
    expect(() =>
      batch.call("onReconnected", () => {
        throw new Error("application bug");
      }),
    ).not.toThrow();
    batch.call("onReconnected", undefined);

    expect(received).toEqual(["a"]);
  });
});

describe("callApp", () => {
  test("calls the callback with its arguments, does nothing without one, and does not throw when it throws", () => {
    const callback = jest.fn();
    callApp("onReconnecting", callback, 1, "two");
    expect(callback).toHaveBeenCalledWith(1, "two");

    expect(() => callApp("onReconnecting", undefined)).not.toThrow();
    expect(() =>
      callApp("onReconnecting", () => {
        throw new Error("application bug");
      }),
    ).not.toThrow();
  });
});
