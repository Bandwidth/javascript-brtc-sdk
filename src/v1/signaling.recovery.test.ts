// Session recovery in Signaling, on the wire: the real Signaling, with only the JSON-RPC websocket client
// faked. Every socket the SDK opens is a FakeRpcClient; a test drives it (open, close, error) and decides
// how the "gateway" answers each call. Test names start with a scenario id
// (R-nn), so the same scenario can be found across the SDKs' tests.
const gateway = {
  clients: [] as any[],
  // Answer for a call; return undefined to leave it pending until the socket goes away
  answer: (method: string, params: any, client: any): Promise<any> | undefined => Promise.resolve({}),
  // Like the real client, fail a pending call after its reply timeout. Off by default, so a test
  // that leaves a call pending across long fake-time advances is not affected.
  replyTimeouts: false,
};

jest.mock("./rpcClient", () => {
  const { EventEmitter } = require("events");
  class RpcTimeoutError extends Error {}
  class FakeRpcClient extends EventEmitter {
    ready = false;
    socket = {};
    calls: { method: string; params: any }[] = [];
    notifications: string[] = [];
    closed = false;
    url: string;
    options: any;
    private pending: ((error: Error) => void)[] = [];
    // Whether the client would still retry by itself, as rpc-websockets' reconnect does
    autoReconnect: boolean;
    constructor(url: string, options: any) {
      super();
      this.url = url;
      this.options = options;
      this.autoReconnect = Boolean(options?.reconnect);
      gateway.clients.push(this);
    }
    setAutoReconnect(value: boolean) {
      this.autoReconnect = value;
    }
    close() {
      this.closed = true;
      this.ready = false;
      this.failPending();
    }
    notify(method: string) {
      this.notifications.push(method);
      return Promise.resolve();
    }
    call(method: string, params: any, timeout: number = 45000): Promise<any> {
      this.calls.push({ method, params });
      const answer = gateway.answer(method, params, this);
      if (answer) {
        return answer;
      }
      return new Promise((_, reject) => {
        this.pending.push(reject);
        if (gateway.replyTimeouts) {
          setTimeout(() => reject(new RpcTimeoutError(`"${method}" reply timeout after ${timeout}ms`)), timeout);
        }
      });
    }
    // Like the real client's: every call still waiting fails at once with the error given
    failPendingCalls(error: Error | ((method: string) => Error)) {
      const pending = this.pending;
      this.pending = [];
      pending.forEach((reject) => reject(typeof error === "function" ? error("call") : error));
    }
    // Like the real client: a call still waiting when the socket goes away fails
    private failPending() {
      const pending = this.pending;
      this.pending = [];
      pending.forEach((reject) => reject(new Error("websocket closed before reply")));
    }
    // Test helpers: what the real client does when its socket opens or goes away
    open() {
      this.ready = true;
      this.emit("open");
    }
    drop(code: number) {
      this.ready = false;
      this.failPending();
      this.emit("close", code);
    }
    fail(message: string) {
      this.emit("error", { message });
    }
  }
  return { RpcClient: FakeRpcClient, RpcTimeoutError, DEFAULT_CALL_TIMEOUT_MS: 45000 };
});

import Signaling, { DEFAULT_RECOVERY_ATTEMPT_INTERVAL_MS, DEFAULT_RECOVERY_WINDOW_MS } from "./signaling";
import { RpcTimeoutError } from "./rpcClient";
import { BandwidthRtcError, BandwidthRtcErrorCode, EndpointType } from "../types";
import logger from "../logging";

const RECOVERED = { recovered: true, publishSdpOffer: { sdpOffer: "p" }, subscribeSdpOffer: { sdpOffer: "s" } };
const W = DEFAULT_RECOVERY_WINDOW_MS;
const P = DEFAULT_RECOVERY_ATTEMPT_INTERVAL_MS;
const flush = () => jest.advanceTimersByTimeAsync(0);
const lastClient = () => gateway.clients[gateway.clients.length - 1];
const param = (client: any, name: string) => new URL(client.url).searchParams.get(name);
const recoverParams = () => gateway.clients.map((client) => param(client, "recover"));

describe("Signaling session recovery", () => {
  let signaling: Signaling;
  let events: { name: string; args: any[] }[];

  async function establish(options: object = {}) {
    gateway.clients.length = 0;
    const connecting = signaling.connect({ endpointToken: "secret-token" }, { websocketUrl: "wss://gw.test/endpoints", ...options });
    gateway.clients[0].open();
    await flush();
    gateway.clients[0].emit("ready", { endpointId: "e-1" });
    await connecting;
    events.length = 0;
  }

  // Opens the current recovery attempt; the gateway answers recoverSession as configured. The owner of
  // the peer connections then reports them connected, which completes the recovery.
  async function recoverOn(client: any) {
    client.open();
    await flush();
    signaling.recoveryComplete();
  }

  // Fails every attempt as it starts, until the session ends for good
  async function failEveryAttempt(message = "network down") {
    while (!eventNames().includes("fatalError")) {
      lastClient().fail(message);
      await jest.advanceTimersByTimeAsync(P);
    }
  }

  // The session ended for good: the calls ended, the socket was dropped, and one terminal error
  const TERMINAL_END = ["sessionEnded", "disconnected", "fatalError"];
  const fatalErrors = () => events.filter((event) => event.name === "fatalError").map((event) => event.args[0]);

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(logger, "error").mockImplementation(() => {});
    gateway.answer = (method) => Promise.resolve(method === "recoverSession" ? RECOVERED : {});
    gateway.replyTimeouts = false;
    signaling = new Signaling();
    events = [];
    for (const name of ["init", "connectionLost", "recovered", "sessionEnded", "fatalError", "disconnected", "ready"]) {
      signaling.on(name, (...args: any[]) => events.push({ name, args }));
    }
    signaling.setRecoverSessionParams(() => ({ publishStreamIds: ["local-1"], subscribeStreams: [{ streamId: "call-1", mid: "2" }] }));
    await establish();
  });

  afterEach(() => {
    signaling.disconnect();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const eventNames = () => events.map((event) => event.name);

  describe("what starts a recovery", () => {
    test("R-01 the socket dies with no close frame (1006): REC(1) with the same uniqueId, recoverSession first", async () => {
      gateway.clients[0].drop(1006);

      expect(gateway.clients).toHaveLength(2);
      const attempt = gateway.clients[1];
      expect(param(attempt, "recover")).toBe("1");
      expect(param(attempt, "uniqueId")).toBe(param(gateway.clients[0], "uniqueId"));
      expect(attempt.options.reconnect).toBe(false);

      attempt.open();
      await flush();

      expect(attempt.calls[0]).toEqual({
        method: "recoverSession",
        params: { attempt: 1, autoAccept: true, publishStreamIds: ["local-1"], subscribeStreams: [{ streamId: "call-1", mid: "2" }] },
      });
      expect(eventNames()).toEqual(["connectionLost", "recovered"]);
      expect(events[1].args[0]).toBe(RECOVERED);
      // Not back until the peers are rebuilt
      expect(signaling.isRecovering).toBe(true);
      signaling.recoveryComplete();
      expect(signaling.isRecovering).toBe(false);
    });

    test.each([
      ["R-02", 1000],
      ["R-03", 1001],
      ["R-04", 1011],
      ["R-04", 4000],
    ])("%s close code %d starts REC(1)", (_id, code) => {
      gateway.clients[0].drop(code);

      expect(eventNames()).toEqual(["connectionLost"]);
      expect(param(lastClient(), "recover")).toBe("1");
    });

    test.each([
      ["R-05", 4401],
      ["R-06", 4409],
    ])("%s close code %d ends the session: one terminal error, no connect", async (_id, code) => {
      gateway.clients[0].drop(code);
      await jest.advanceTimersByTimeAsync(W * 2);

      expect(gateway.clients).toHaveLength(1);
      expect(eventNames()).toEqual(["sessionEnded", "disconnected", "fatalError"]);
      const error = events[2].args[0];
      expect(error.terminal).toBe(true);
      expect(error.code).toBe(BandwidthRtcErrorCode.CONNECTION_CLOSED);
    });

    test("R-07 a socket error with no close event starts REC(1)", () => {
      gateway.clients[0].fail("read ECONNRESET");

      expect(eventNames()).toEqual(["connectionLost"]);
      expect(gateway.clients[0].closed).toBe(true);
      expect(param(lastClient(), "recover")).toBe("1");
    });

    test("R-08 a signaling ping with no reply starts REC(1)", async () => {
      gateway.answer = (method) => (method === "ping" ? Promise.reject(new RpcTimeoutError("timeout")) : Promise.resolve({}));

      await jest.advanceTimersByTimeAsync(60000);

      expect(eventNames()).toEqual(["connectionLost"]);
      expect(gateway.clients[0].closed).toBe(true);
      expect(param(lastClient(), "recover")).toBe("1");
    });

    test("R-11 a loss reported from outside the socket closes it without a leave and starts REC(1)", () => {
      signaling.reportConnectionLost("subscribe peer connection failed");

      expect(eventNames()).toEqual(["connectionLost"]);
      expect(gateway.clients[0].closed).toBe(true);
      expect(gateway.clients[0].notifications).not.toContain("leave");
      expect(param(lastClient(), "recover")).toBe("1");
    });

    test("R-13 disconnect() while connected sends a leave and never reconnects", async () => {
      signaling.disconnect();
      await jest.advanceTimersByTimeAsync(W * 2);

      expect(gateway.clients[0].notifications).toContain("leave");
      expect(gateway.clients).toHaveLength(1);
      expect(eventNames()).toEqual(["disconnected"]);
    });
  });

  describe("the attempt loop", () => {
    test("R-40 the first attempt starts at once, not after a pause", () => {
      gateway.clients[0].drop(1006);

      expect(recoverParams()).toEqual([null, "1"]);
    });

    test("R-41 failed attempts are retried one at a time, a pause apart, counting recover=N", async () => {
      gateway.clients[0].drop(1006);
      gateway.clients[1].fail("Unexpected server response: 503");

      await jest.advanceTimersByTimeAsync(P - 1);
      expect(gateway.clients).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(1);
      expect(recoverParams()).toEqual([null, "1", "2"]);
      gateway.clients[2].drop(1006);
      await jest.advanceTimersByTimeAsync(P);
      expect(recoverParams()).toEqual([null, "1", "2", "3"]);

      await recoverOn(gateway.clients[3]);
      expect(gateway.clients[3].calls[0].params.attempt).toBe(3);
      expect(eventNames()).toEqual(["connectionLost", "recovered"]);
      expect(new Set(gateway.clients.map((client) => param(client, "uniqueId"))).size).toBe(1);
    });

    test("R-42 the gateway refuses the recovery (recovered: false): a failed attempt, so REC(n+1) as the same device after P; no stream event, no setMediaPreferences", async () => {
      let refuse = true;
      gateway.answer = (method) =>
        method === "recoverSession" ? Promise.resolve(refuse ? { recovered: false, reason: "cannotRecover" } : RECOVERED) : Promise.resolve({});
      gateway.clients[0].drop(1006);
      gateway.clients[1].open();
      await flush();

      expect(gateway.clients[1].closed).toBe(true);
      expect(eventNames()).toEqual(["connectionLost"]);
      await jest.advanceTimersByTimeAsync(P - 1);
      expect(gateway.clients).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(1);
      expect(recoverParams()).toEqual([null, "1", "2"]);
      expect(new Set(gateway.clients.map((client) => param(client, "uniqueId"))).size).toBe(1);

      refuse = false;
      await recoverOn(gateway.clients[2]);
      expect(gateway.clients.flatMap((client) => client.calls.map((call: any) => call.method)).filter((m: string) => m !== "recoverSession")).toEqual([
        "setMediaPreferences",
      ]);
      expect(eventNames()).toEqual(["connectionLost", "recovered"]);
      expect(signaling.isRecovering).toBe(false);
    });

    test("R-42 a gateway that refuses every attempt: attempts for the whole window, then one terminal error", async () => {
      gateway.answer = (method) => (method === "recoverSession" ? Promise.resolve({ recovered: false }) : Promise.resolve({}));
      gateway.clients[0].drop(1006);
      while (!eventNames().includes("fatalError")) {
        lastClient().open();
        await jest.advanceTimersByTimeAsync(P);
      }

      expect(gateway.clients.slice(1)).toHaveLength(W / P);
      expect(gateway.clients.slice(1).every((client) => client.calls.every((call: any) => call.method === "recoverSession"))).toBe(true);
      expect(eventNames()).toEqual(["connectionLost", ...TERMINAL_END]);
      expect(fatalErrors()).toEqual([expect.objectContaining({ terminal: true, code: BandwidthRtcErrorCode.CONNECTION_LOST })]);
    });

    test("R-43 a gateway that does not know recoverSession (method not found): setMediaPreferences on that same socket, as the same device, and the session goes on as a recovery that brought back nothing", async () => {
      signaling.disconnect();
      await establish({ autoAccept: false });
      const offers = { publishSdpOffer: { sdpOffer: "p" }, subscribeSdpOffer: { sdpOffer: "s" } };
      gateway.answer = (method) =>
        method === "recoverSession"
          ? Promise.reject({ code: -32601, message: "Method not found" })
          : Promise.resolve(method === "setMediaPreferences" ? offers : {});
      gateway.clients[0].drop(1006);
      const attempt = gateway.clients[1];
      attempt.open();
      await flush();

      expect(attempt.calls.map((call: any) => call.method)).toEqual(["recoverSession", "setMediaPreferences"]);
      expect(attempt.calls[1].params).toEqual({ protocol: "WEBRTC", autoAccept: false, supportsRecovery: true });
      expect(param(attempt, "uniqueId")).toBe(param(gateway.clients[0], "uniqueId"));
      expect(eventNames()).toEqual(["connectionLost", "recovered"]);
      expect(events[1].args[0]).toEqual({ ...offers, recovered: true });
      // Complete once the owner reports the new peers connected, like any recovery
      expect(signaling.isRebuilding).toBe(true);
      signaling.recoveryComplete();
      expect(signaling.isRecovering).toBe(false);
      await jest.advanceTimersByTimeAsync(W);
      expect(gateway.clients).toHaveLength(2);
      expect(fatalErrors()).toEqual([]);
    });

    test("R-43 setMediaPreferences on that socket failing is a failed attempt: the next attempt follows after P", async () => {
      gateway.answer = (method) =>
        method === "recoverSession"
          ? Promise.reject({ code: -32601, message: "Method not found" })
          : method === "setMediaPreferences"
            ? Promise.reject({ code: -32000, message: "not now" })
            : Promise.resolve({});
      gateway.clients[0].drop(1006);
      gateway.clients[1].open();
      await flush();
      expect(eventNames()).toEqual(["connectionLost"]);
      expect(gateway.clients[1].closed).toBe(true);
      await jest.advanceTimersByTimeAsync(P);

      expect(recoverParams()).toEqual([null, "1", "2"]);
    });

    test("R-42 any other JSON-RPC error reply to recoverSession is a failed attempt, retried for the window", async () => {
      gateway.answer = (method) => (method === "recoverSession" ? Promise.reject({ code: -32000, message: "cannot recover" }) : Promise.resolve({}));
      gateway.clients[0].drop(1006);
      gateway.clients[1].open();
      await flush();
      expect(eventNames()).toEqual(["connectionLost"]);
      await jest.advanceTimersByTimeAsync(P);

      expect(recoverParams()).toEqual([null, "1", "2"]);
      while (!eventNames().includes("fatalError")) {
        lastClient().open();
        await jest.advanceTimersByTimeAsync(P);
      }
      expect(gateway.clients.slice(1)).toHaveLength(W / P);
      expect(eventNames()).toEqual(["connectionLost", ...TERMINAL_END]);
    });

    test("R-44 an attempt whose socket closes before the recoverSession reply is a failed attempt", async () => {
      gateway.answer = (method) => (method === "recoverSession" ? undefined : Promise.resolve({}));
      gateway.clients[0].drop(1006);
      gateway.clients[1].open();
      await flush();
      gateway.clients[1].drop(1006);

      await jest.advanceTimersByTimeAsync(P);
      expect(recoverParams()).toEqual([null, "1", "2"]);
      expect(eventNames()).toEqual(["connectionLost"]);
    });

    test("R-45 every attempt fails for the whole window: W / P attempts, all as the same device with recover=1..N, none at or after W, then one terminal error", async () => {
      gateway.clients[0].drop(1006);
      await failEveryAttempt();

      const attempts = gateway.clients.slice(1);
      expect(W / P).toBe(60);
      expect(attempts).toHaveLength(W / P);
      expect(attempts.map((client) => param(client, "recover"))).toEqual(attempts.map((_, i) => String(i + 1)));
      expect(new Set(gateway.clients.map((client) => param(client, "uniqueId"))).size).toBe(1);
      expect(eventNames()).toEqual(["connectionLost", ...TERMINAL_END]);
      expect(fatalErrors()).toEqual([expect.objectContaining({ terminal: true, code: BandwidthRtcErrorCode.CONNECTION_LOST })]);
      await jest.advanceTimersByTimeAsync(W);
      expect(gateway.clients).toHaveLength(1 + W / P);
    });

    test("R-46 an attempt whose socket has not opened when the window ends is abandoned, and the session ends at once", async () => {
      gateway.clients[0].drop(1006);
      const hung = gateway.clients[1];

      await jest.advanceTimersByTimeAsync(W - 1);
      expect(gateway.clients).toHaveLength(2);
      expect(eventNames()).toEqual(["connectionLost"]);
      await jest.advanceTimersByTimeAsync(1);

      expect(hung.closed).toBe(true);
      expect(gateway.clients).toHaveLength(2);
      expect(eventNames()).toEqual(["connectionLost", ...TERMINAL_END]);
    });

    test("R-47 an attempt open and awaiting its reply when the window ends is never abandoned", async () => {
      gateway.answer = (method) => (method === "recoverSession" ? undefined : Promise.resolve({}));
      gateway.clients[0].drop(1006);
      const attempt = gateway.clients[1];
      attempt.open();
      await flush();

      await jest.advanceTimersByTimeAsync(W + 5000);
      expect(gateway.clients).toHaveLength(2);
      expect(attempt.closed).toBe(false);

      // When it does fail, past the window, the session ends at once, with no pause and no further REC
      attempt.drop(1006);
      expect(eventNames()).toEqual(["connectionLost", ...TERMINAL_END]);
      await jest.advanceTimersByTimeAsync(W);
      expect(recoverParams()).toEqual([null, "1"]);
    });

    test("R-47 an attempt open when the window ends that then succeeds recovers the session", async () => {
      let answerRecover: (result: any) => void = () => undefined;
      gateway.answer = (method) => (method === "recoverSession" ? new Promise((resolve) => (answerRecover = resolve)) : Promise.resolve({}));
      gateway.clients[0].drop(1006);
      const attempt = gateway.clients[1];
      attempt.open();
      await flush();
      await jest.advanceTimersByTimeAsync(W + 5000);

      answerRecover(RECOVERED);
      await flush();
      signaling.recoveryComplete();

      expect(eventNames()).toEqual(["connectionLost", "recovered"]);
      expect(signaling.isRecovering).toBe(false);
      expect(gateway.clients).toHaveLength(2);
    });

    test("R-48 a second loss during the recovery is a failed attempt; the window is not restarted", async () => {
      gateway.answer = (method) => (method === "recoverSession" ? undefined : Promise.resolve({}));
      gateway.clients[0].drop(1006);
      await jest.advanceTimersByTimeAsync(5000);
      gateway.clients[1].open();
      await flush();
      gateway.clients[1].drop(1006);
      await jest.advanceTimersByTimeAsync(P);
      await failEveryAttempt();

      // Attempt 1 ran from 0 to 5 s; the others started at 6, 7, ... 59 s. A window restarted at the
      // second loss would have allowed attempts until 65 s.
      expect(gateway.clients.slice(1)).toHaveLength(1 + (W - 6000) / P);
      expect(fatalErrors()).toHaveLength(1);
      expect(eventNames().filter((name) => name === "connectionLost")).toHaveLength(1);
    });

    test("R-49 a loss after recovered: true but before the peers are rebuilt is a failed attempt of the same recovery", async () => {
      gateway.clients[0].drop(1006);
      gateway.clients[1].open();
      await flush();
      expect(signaling.isRebuilding).toBe(true);

      // The rebuilt peers fail before both connect
      signaling.reportConnectionLost("publish peer connection failed");
      await jest.advanceTimersByTimeAsync(P);

      expect(recoverParams()).toEqual([null, "1", "2"]);
      expect(eventNames()).toEqual(["connectionLost", "recovered"]);
      await recoverOn(gateway.clients[2]);
      expect(gateway.clients[2].calls[0].params.attempt).toBe(2);
      expect(signaling.isRecovering).toBe(false);
    });

    test("R-50 a later loss starts a new window, and recover=N keeps counting for the whole session", async () => {
      gateway.clients[0].drop(1006);
      await recoverOn(gateway.clients[1]);
      await jest.advanceTimersByTimeAsync(60_000);

      gateway.clients[1].drop(1006);

      expect(recoverParams()).toEqual([null, "1", "2"]);
      expect(eventNames().filter((name) => name === "connectionLost")).toHaveLength(2);
      // A new window from the second loss: attempts may start until W after it
      await failEveryAttempt();
      expect(gateway.clients.slice(2).map((client) => param(client, "recover"))[0]).toBe("2");
      expect(gateway.clients.slice(2)).toHaveLength(W / P);
    });

    test.each([
      ["R-51", "Unexpected server response: 403"],
      ["R-52", "Unexpected server response: 409"],
    ])("%s an HTTP refusal of every attempt's socket is retried, as the same device, for the whole window, then one terminal error", async (_id, refusal) => {
      gateway.clients[0].drop(1006);
      await failEveryAttempt(refusal);
      await jest.advanceTimersByTimeAsync(W);

      expect(gateway.clients).toHaveLength(1 + W / P);
      expect(gateway.clients.slice(1).every((client) => param(client, "recover") !== null)).toBe(true);
      expect(new Set(gateway.clients.map((client) => param(client, "uniqueId"))).size).toBe(1);
      expect(fatalErrors()).toEqual([expect.objectContaining({ terminal: true, code: BandwidthRtcErrorCode.CONNECTION_LOST })]);
    });

    test("R-53 a 503 on early attempts, then an accepted attempt, recovers", async () => {
      gateway.clients[0].drop(1006);
      gateway.clients[1].fail("Unexpected server response: 503");
      await jest.advanceTimersByTimeAsync(P);
      gateway.clients[2].fail("Unexpected server response: 503");
      await jest.advanceTimersByTimeAsync(P);

      await recoverOn(gateway.clients[3]);

      expect(recoverParams()).toEqual([null, "1", "2", "3"]);
      expect(eventNames()).toEqual(["connectionLost", "recovered"]);
    });
  });

  describe("app actions during a recovery", () => {
    test("R-35 a call in flight when the connection is lost fails and is never sent again", async () => {
      gateway.answer = (method) => (method === "requestOutboundConnection" ? undefined : Promise.resolve(method === "recoverSession" ? RECOVERED : {}));
      const outbound = signaling.requestOutboundConnection("+15551234567", EndpointType.PHONE_NUMBER);

      gateway.clients[0].drop(1006);
      await expect(outbound).rejects.toThrow("websocket closed before reply");
      await recoverOn(gateway.clients[1]);

      const sent = gateway.clients.flatMap((client) => client.calls).filter((call: any) => call.method === "requestOutboundConnection");
      expect(sent).toHaveLength(1);
    });

    test("R-66 disconnect() while recovering returns at once and leaves once the session is back", async () => {
      gateway.clients[0].drop(1006);
      expect(signaling.disconnect()).toBeUndefined();
      const attempt = gateway.clients[1];
      attempt.open();
      await flush();

      expect(attempt.calls.map((call: any) => call.method)).toEqual(["recoverSession"]);
      expect(attempt.notifications).toEqual(["leave"]);
      expect(eventNames()).toEqual(["connectionLost", "disconnected"]);
      expect(gateway.clients).toHaveLength(2);
    });

    test("R-67 disconnect() while recovering, and the recovery fails: no connect just to leave, no terminal error", async () => {
      gateway.clients[0].drop(1006);
      signaling.disconnect();
      while (lastClient().listenerCount("error") > 0) {
        lastClient().fail("network down");
        await jest.advanceTimersByTimeAsync(P);
      }
      await jest.advanceTimersByTimeAsync(W);

      expect(gateway.clients.slice(1).every((client) => param(client, "recover") !== null)).toBe(true);
      expect(gateway.clients.some((client) => client.notifications.includes("leave"))).toBe(false);
      expect(eventNames()).toEqual(["connectionLost", "disconnected"]);
    });

    test("R-66 disconnect() after recovered: true, before the new peers connect, leaves on that socket at once", async () => {
      gateway.clients[0].drop(1006);
      const attempt = gateway.clients[1];
      attempt.open();
      await flush();
      expect(signaling.isRebuilding).toBe(true);

      expect(signaling.disconnect()).toBeUndefined();

      expect(attempt.notifications).toEqual(["leave"]);
      expect(attempt.closed).toBe(true);
      expect(signaling.isRecovering).toBe(false);
      // The owner reporting the peers connected afterwards does not bring the session back
      signaling.recoveryComplete();
      await jest.advanceTimersByTimeAsync(W);
      expect(signaling.isRecovering).toBe(false);
      expect(eventNames()).toEqual(["connectionLost", "recovered", "disconnected"]);
      expect(gateway.clients).toHaveLength(2);
    });

    test("R-45 connect() from inside the terminal end of a window that ran out starts a new session that the teardown leaves alone", async () => {
      let reconnecting: Promise<void> | undefined;
      signaling.on("sessionEnded", () => {
        reconnecting = signaling.connect({ endpointToken: "secret-token" }, { websocketUrl: "wss://gw.test/endpoints" });
      });
      gateway.clients[0].drop(1006);
      await failEveryAttempt();

      const next = lastClient();
      expect(gateway.clients).toHaveLength(2 + W / P);
      expect(param(next, "recover")).toBeNull();
      expect(next.closed).toBe(false);
      next.open();
      await flush();
      next.emit("ready", { endpointId: "e-1" });
      await expect(reconnecting).resolves.toBeUndefined();
      // The old session is reported disconnected once, by the connect() that replaced it
      expect(eventNames()).toEqual(["connectionLost", "sessionEnded", "disconnected", "fatalError", "init", "ready"]);
      expect(lastClient()).toBe(next);
    });

    describe("R-14 a close before the gateway has answered the setup (setMediaPreferences) fails connect() once: no retry, no recovery", () => {
      // connect() on a socket whose setMediaPreferences is never answered; how the call settled, if it has
      async function connectUnanswered() {
        signaling.disconnect();
        gateway.clients.length = 0;
        events.length = 0;
        gateway.answer = (method) => (method === "setMediaPreferences" ? undefined : Promise.resolve({}));
        let outcome: { value?: any; error?: any } | undefined;
        signaling.connect({ endpointToken: "secret-token" }, { websocketUrl: "wss://gw.test/endpoints" }).then(
          (value) => (outcome = { value }),
          (error) => (outcome = { error }),
        );
        return () => outcome;
      }
      const expectFailedOnce = () => {
        expect(fatalErrors()).toHaveLength(1);
        expect(fatalErrors()[0]).toMatchObject({ terminal: true, code: BandwidthRtcErrorCode.CONNECT_FAILED });
        // Torn down before the application is told, as at the session's end for good
        expect(eventNames()).toEqual(["disconnected", "fatalError"]);
        expect(gateway.clients).toHaveLength(1);
        expect(signaling.isRecovering).toBe(false);
      };

      test("R-14 the socket opened and setMediaPreferences is unanswered: connect() rejects", async () => {
        const outcome = await connectUnanswered();
        gateway.clients[0].open();
        await flush();

        gateway.clients[0].drop(1006);
        await jest.advanceTimersByTimeAsync(W);

        expect(outcome()?.error).toMatchObject({ terminal: true, code: BandwidthRtcErrorCode.CONNECT_FAILED });
        expectFailedOnce();
      });

      test("R-14 the gateway's ready came before the setMediaPreferences answer, so connect() has resolved: the failure is the one terminal error", async () => {
        const outcome = await connectUnanswered();
        gateway.clients[0].open();
        await flush();
        gateway.clients[0].emit("ready", { endpointId: "e-1" });
        await flush();
        expect(outcome()).toEqual({ value: undefined });
        events.length = 0;

        gateway.clients[0].drop(1006);
        await jest.advanceTimersByTimeAsync(W);

        expectFailedOnce();
      });
    });

    describe("R-14 before the setup is answered, the client's own retry (a socket that never opens, or a 1001 close) runs for at most recoveryWindowMs", () => {
      // connect() whose first socket has not opened yet; how the call settled, if it has. The real client
      // reports a socket that never opens with an error event and no close, and retries every second by
      // itself on the same client object: a test drives that with fail() and, for a retry that gets
      // through, open() on the same client.
      async function connectPending() {
        signaling.disconnect();
        gateway.clients.length = 0;
        events.length = 0;
        let outcome: { value?: any; error?: any } | undefined;
        signaling.connect({ endpointToken: "secret-token" }, { websocketUrl: "wss://gw.test/endpoints" }).then(
          (value) => (outcome = { value }),
          (error) => (outcome = { error }),
        );
        return () => outcome;
      }
      // The client's retries until the test's limit, one a second, each failing before it opens
      async function failRetriesFor(ms: number, outcome: () => any) {
        for (let waited = 0; waited < ms && outcome() === undefined; waited += P) {
          gateway.clients[0].fail("connect ECONNREFUSED");
          await jest.advanceTimersByTimeAsync(P);
        }
      }
      const expectFailedOnce = (outcome: () => any) => {
        expect(outcome()?.error).toMatchObject({ terminal: true, code: BandwidthRtcErrorCode.CONNECT_FAILED });
        expect(fatalErrors()).toHaveLength(1);
        // Torn down before the application is told, as at the session's end for good
        expect(eventNames()).toEqual(["disconnected", "fatalError"]);
        // The retries stop: the client may not retry, and an open it reported anyway reaches nothing
        expect(gateway.clients).toHaveLength(1);
        expect(gateway.clients[0].autoReconnect).toBe(false);
        expect(gateway.clients[0].listenerCount("open")).toBe(0);
        expect(signaling.isRecovering).toBe(false);
      };

      test("R-14 the first socket never opens, then a retry inside the window gets through: connect() resolves, as on main", async () => {
        const outcome = await connectPending();
        await failRetriesFor(W - 5 * P, outcome);
        expect(outcome()).toBeUndefined();

        gateway.clients[0].open();
        await flush();
        gateway.clients[0].emit("ready", { endpointId: "e-1" });
        await flush();

        expect(outcome()).toEqual({ value: undefined });
        expect(eventNames()).toEqual(["init", "ready"]);
        expect(gateway.clients).toHaveLength(1);
      });

      test("R-14 a retry that gets through one second before the window ends is not failed when it ends: the bound stops at the setup answer", async () => {
        const outcome = await connectPending();
        await failRetriesFor(W - P, outcome);

        gateway.clients[0].open();
        await flush();
        gateway.clients[0].emit("ready", { endpointId: "e-1" });
        await flush();
        expect((signaling as any).setupRetryTimer).toBeUndefined();
        await jest.advanceTimersByTimeAsync(2 * W);

        expect(outcome()).toEqual({ value: undefined });
        expect(fatalErrors()).toHaveLength(0);
        expect(eventNames()).toEqual(["init", "ready"]);
        expect(gateway.clients[0].closed).toBe(false);
        expect(gateway.clients).toHaveLength(1);
      });

      test("R-14 the first socket never opens for the whole window: connect() rejects once, and the retries stop", async () => {
        const outcome = await connectPending();
        await failRetriesFor(W + 5 * P, outcome);
        await jest.advanceTimersByTimeAsync(W);

        expectFailedOnce(outcome);
      });

      test("R-14 a 1001 close before the setup is answered, then a retry inside the window gets through: connect() resolves, as on main", async () => {
        const outcome = await connectPending();
        gateway.answer = (method) => (method === "setMediaPreferences" ? undefined : Promise.resolve({}));
        gateway.clients[0].open();
        await flush();
        gateway.clients[0].drop(1001);
        gateway.answer = () => Promise.resolve({});
        await failRetriesFor(10 * P, outcome);

        gateway.clients[0].open();
        await flush();
        gateway.clients[0].emit("ready", { endpointId: "e-1" });
        await flush();

        expect(outcome()).toEqual({ value: undefined });
        expect(eventNames()).toEqual(["init", "ready"]);
      });

      test("R-14 a 1001 close before the setup is answered, then no retry gets through for the whole window: connect() rejects once, and the retries stop", async () => {
        const outcome = await connectPending();
        gateway.answer = (method) => (method === "setMediaPreferences" ? undefined : Promise.resolve({}));
        gateway.clients[0].open();
        await flush();
        gateway.clients[0].drop(1001);
        await failRetriesFor(W + 5 * P, outcome);
        await jest.advanceTimersByTimeAsync(W);

        expectFailedOnce(outcome);
      });

      test("R-14 R-136 (g) disconnect() during the retries stops them; connect() rejects at once with the not-connected error, and nothing is reported", async () => {
        const outcome = await connectPending();
        await failRetriesFor(3 * P, outcome);

        signaling.disconnect();
        await flush();
        expect(outcome()?.error).toBeInstanceOf(BandwidthRtcError);
        expect(outcome()?.error.message).toBe("Not connected: disconnected");
        await jest.advanceTimersByTimeAsync(2 * W);

        expect(fatalErrors()).toHaveLength(0);
        expect(gateway.clients).toHaveLength(1);
        expect(gateway.clients[0].autoReconnect).toBe(false);
        expect(gateway.clients[0].listenerCount("open")).toBe(0);
      });
    });

    test("R-70 a device call with no socket and no recovery under way rejects, before connect and after the end", async () => {
      const unconnected = new Signaling();
      await expect(unconnected.acceptStream()).rejects.toThrow("not connected");

      gateway.clients[0].drop(4409);
      await expect(signaling.hangupConnection("call-1", EndpointType.CALL_ID)).rejects.toThrow("not connected");
    });

    test("R-71 connect() while recovering starts nothing and resolves when the session is back", async () => {
      gateway.clients[0].drop(1006);
      let settled = false;
      const connecting = signaling.connect({ endpointToken: "new-token" }).then(() => (settled = true));
      await flush();
      expect(gateway.clients).toHaveLength(2);
      expect(settled).toBe(false);

      gateway.clients[1].open();
      await flush();
      expect(settled).toBe(false);
      signaling.recoveryComplete();
      await connecting;

      expect(gateway.clients).toHaveLength(2);
      expect(eventNames()).toEqual(["connectionLost", "recovered"]);
    });

    test("R-71 connect() while recovering rejects with the terminal error when the session ends", async () => {
      gateway.clients[0].drop(1006);
      const connecting = signaling.connect({ endpointToken: "new-token" });
      connecting.catch(() => undefined);
      await failEveryAttempt();

      await expect(connecting).rejects.toMatchObject({ terminal: true, code: BandwidthRtcErrorCode.CONNECTION_LOST });
    });
  });

  describe("disconnect() during a recovery, then connect()", () => {
    // The new session's first connect: answered, then the gateway's ready
    async function settleNewSession(connecting: Promise<void>) {
      const next = lastClient();
      next.open();
      await flush();
      next.emit("ready", { endpointId: "e-1" });
      await connecting;
      return next;
    }

    async function expectNewSession(connecting: Promise<void>, old: any[]) {
      const next = await settleNewSession(connecting);
      expect(param(next, "recover")).toBeNull();
      expect(param(next, "uniqueId")).toBe(param(gateway.clients[0], "uniqueId"));
      expect(next.calls[0].method).toBe("setMediaPreferences");
      expect(old.every((client) => client.closed || !client.ready)).toBe(true);
      expect(old.some((client) => client.notifications.includes("leave"))).toBe(false);
      expect(eventNames().filter((name) => name === "ready")).toHaveLength(1);
      expect(fatalErrors()).toEqual([]);
      const clients = gateway.clients.length;
      await jest.advanceTimersByTimeAsync(W);
      expect(gateway.clients).toHaveLength(clients);
      // A later loss of the new session starts at recover=1
      next.drop(1006);
      expect(param(lastClient(), "recover")).toBe("1");
    }

    test("R-114 (a) connect() in a pause between attempts: the attempts stop and a new session starts", async () => {
      gateway.clients[0].drop(1006);
      gateway.clients[1].fail("network down");
      signaling.disconnect();
      const old = [...gateway.clients];

      const connecting = signaling.connect({ endpointToken: "secret-token" }, { websocketUrl: "wss://gw.test/endpoints" });
      expect(gateway.clients).toHaveLength(old.length + 1);
      await expectNewSession(connecting, old);
    });

    test("R-114 (b) connect() while an attempt's socket is opening: that attempt is abandoned and a new session starts", async () => {
      gateway.clients[0].drop(1006);
      const opening = gateway.clients[1];
      signaling.disconnect();

      const connecting = signaling.connect({ endpointToken: "secret-token" }, { websocketUrl: "wss://gw.test/endpoints" });
      expect(opening.closed).toBe(true);
      await expectNewSession(connecting, [gateway.clients[0], opening]);
    });

    test("R-114 (c) connect() while an attempt waits for its recoverSession reply: that attempt is abandoned with no leave, and a new session starts", async () => {
      gateway.answer = (method) => (method === "recoverSession" ? undefined : Promise.resolve({}));
      gateway.clients[0].drop(1006);
      const waiting = gateway.clients[1];
      waiting.open();
      await flush();
      signaling.disconnect();

      gateway.answer = (method) => Promise.resolve(method === "recoverSession" ? RECOVERED : {});
      const connecting = signaling.connect({ endpointToken: "secret-token" }, { websocketUrl: "wss://gw.test/endpoints" });
      expect(waiting.closed).toBe(true);
      await expectNewSession(connecting, [gateway.clients[0], waiting]);
      expect(waiting.calls.map((call: any) => call.method)).toEqual(["recoverSession"]);
    });

    test("R-66 an attempt answered method-not-found while only the leave is owed gets no setup and no leave: its socket is closed and the attempts stop", async () => {
      gateway.answer = (method) => (method === "recoverSession" ? Promise.reject({ code: -32601, message: "method not found" }) : Promise.resolve({}));
      gateway.clients[0].drop(1006);
      gateway.clients[1].fail("network down");
      signaling.disconnect();
      await jest.advanceTimersByTimeAsync(P);
      const attempt = lastClient();
      attempt.open();
      await flush();
      await jest.advanceTimersByTimeAsync(W);

      expect(attempt.calls.map((call: any) => call.method)).toEqual(["recoverSession"]);
      // On a gateway from before recovery that connection has no session to leave
      expect(attempt.notifications).toEqual([]);
      expect(attempt.closed).toBe(true);
      expect(recoverParams()).toEqual([null, "1", "2"]);
      expect(eventNames()).toEqual(["connectionLost", "disconnected"]);
    });

    test("R-71 without a disconnect() first, connect() during a recovery still starts nothing", async () => {
      gateway.clients[0].drop(1006);
      signaling.connect({ endpointToken: "secret-token" }).catch(() => undefined);
      expect(gateway.clients).toHaveLength(2);
    });

    test("R-66 a device call made after disconnect() during a recovery is rejected at once and never sent on a recovery socket", async () => {
      gateway.answer = (method) => (method === "recoverSession" ? undefined : Promise.resolve({}));
      gateway.clients[0].drop(1006);
      const attempt = gateway.clients[1];
      attempt.open();
      await flush();
      signaling.disconnect();

      expect(signaling.isRecovering).toBe(false);
      await expect(signaling.hangupConnection("call-1", EndpointType.CALL_ID)).rejects.toThrow("not connected");
      expect(attempt.calls.map((call: any) => call.method)).toEqual(["recoverSession"]);
    });
  });

  describe("recoverSession carries autoAccept", () => {
    test.each([false, true])("R-116 every recoverSession carries the session's autoAccept (%s), on every attempt", async (autoAccept) => {
      signaling.disconnect();
      await establish({ autoAccept });
      gateway.answer = (method) => (method === "recoverSession" ? Promise.resolve({ recovered: false }) : Promise.resolve({}));
      gateway.clients[0].drop(1006);
      gateway.clients[1].open();
      await jest.advanceTimersByTimeAsync(P);
      gateway.clients[2].open();
      await flush();

      const sent = gateway.clients.slice(1).map((client) => client.calls[0]);
      expect(sent.map((call: any) => call.method)).toEqual(["recoverSession", "recoverSession"]);
      expect(sent.map((call: any) => call.params.autoAccept)).toEqual([autoAccept, autoAccept]);
      expect(gateway.clients[0].calls[0].params.autoAccept).toBe(autoAccept);
    });

    test("R-116 with no autoAccept from the app, recoverSession carries true, as setMediaPreferences does", async () => {
      gateway.clients[0].drop(1006);
      gateway.clients[1].open();
      await flush();

      expect(gateway.clients[0].calls[0].params.autoAccept).toBe(true);
      expect(gateway.clients[1].calls[0].params.autoAccept).toBe(true);
    });
  });

  describe("teardown of a session that ends between attempts", () => {
    // A session between recovery attempts has no socket; ending it there must still stop the batcher
    async function withBatcher() {
      signaling.disconnect();
      const batcher = { on: jest.fn(), shutdown: jest.fn(), getDiagnostics: jest.fn(() => ({ logs: [] })) };
      signaling = new Signaling(batcher as any);
      for (const name of ["sessionEnded", "fatalError", "disconnected"]) {
        signaling.on(name, (...args: any[]) => events.push({ name, args }));
      }
      await establish();
      return batcher;
    }

    test("R-67 disconnect() during a recovery that then fails: the diagnostics batcher is shut down once", async () => {
      const batcher = await withBatcher();
      gateway.clients[0].drop(1006);
      signaling.disconnect();
      while (lastClient().listenerCount("error") > 0) {
        lastClient().fail("network down");
        await jest.advanceTimersByTimeAsync(P);
      }

      expect(eventNames()).toEqual(["disconnected"]);
      expect(batcher.shutdown).toHaveBeenCalledTimes(1);
    });

    test("R-45 the window ends with the last attempt's socket never opened: the diagnostics batcher is shut down once", async () => {
      const batcher = await withBatcher();
      gateway.clients[0].drop(1006);
      await failEveryAttempt();

      expect(eventNames()).toEqual(TERMINAL_END);
      expect(batcher.shutdown).toHaveBeenCalledTimes(1);
    });
  });

  describe("network and platform", () => {
    test("R-86 timers throttled in a hidden tab: the window is wall-clock time, so no attempt starts after it", async () => {
      gateway.clients[0].drop(1006);
      gateway.clients[1].fail("network down");
      // The pause timer fires late, well after the window ended
      jest.setSystemTime(Date.now() + W + 5000);
      await jest.advanceTimersByTimeAsync(P);

      expect(recoverParams()).toEqual([null, "1"]);
      expect(eventNames()).toEqual(["connectionLost", ...TERMINAL_END]);
    });
  });

  describe("identity, parameters and logging", () => {
    test("R-90 the uniqueId is the same on the first connect, every REC and a later connect()", async () => {
      const ids = [param(gateway.clients[0], "uniqueId")];
      gateway.clients[0].drop(1006);
      gateway.clients[1].fail("network down");
      await jest.advanceTimersByTimeAsync(P);
      await recoverOn(gateway.clients[2]);
      ids.push(param(gateway.clients[1], "uniqueId"), param(gateway.clients[2], "uniqueId"));
      signaling.disconnect();
      await establish();
      ids.push(param(gateway.clients[0], "uniqueId"));

      expect(new Set(ids).size).toBe(1);
    });

    test("R-90 R-91 never a new device: through refusals, a window that runs out and the connect() after it, every connect carries the first uniqueId", async () => {
      const first = param(gateway.clients[0], "uniqueId");
      gateway.answer = (method) => (method === "recoverSession" ? Promise.resolve({ recovered: false }) : Promise.resolve({}));
      gateway.clients[0].drop(1006);
      while (!eventNames().includes("fatalError")) {
        lastClient().open();
        await jest.advanceTimersByTimeAsync(P);
      }
      const ids = gateway.clients.map((client) => param(client, "uniqueId"));
      await establish();
      ids.push(param(gateway.clients[0], "uniqueId"));

      expect(ids).toHaveLength(2 + W / P);
      expect(new Set(ids)).toEqual(new Set([first]));
    });

    test("R-87 R-91 the uniqueId changes only with a new SDK instance, never with a new token", async () => {
      const first = param(gateway.clients[0], "uniqueId");
      signaling.disconnect();
      signaling.connect({ endpointToken: "another-token" }, { websocketUrl: "wss://gw.test/endpoints" }).catch(() => undefined);
      expect(param(lastClient(), "endpointToken")).toBe("another-token");
      expect(param(lastClient(), "uniqueId")).toBe(first);
      signaling.disconnect();

      const reloaded = new Signaling();
      reloaded.connect({ endpointToken: "t" }, { websocketUrl: "wss://gw.test/endpoints" }).catch(() => undefined);
      expect(param(lastClient(), "uniqueId")).not.toBe(first);
      reloaded.disconnect();
    });

    test("R-92 recover is absent on the first connect, counts the whole session across losses, and starts again only with a connect()", async () => {
      gateway.clients[0].drop(1006);
      gateway.clients[1].fail("network down");
      await jest.advanceTimersByTimeAsync(P);
      await recoverOn(gateway.clients[2]);
      gateway.clients[2].drop(1006);
      await recoverOn(gateway.clients[3]);

      expect(recoverParams()).toEqual([null, "1", "2", "3"]);
      expect(gateway.clients[2].calls[0].params.attempt).toBe(2);
      expect(gateway.clients[3].calls[0].params.attempt).toBe(3);
      signaling.disconnect();
      await establish();
      gateway.clients[0].drop(1006);
      expect(recoverParams()).toEqual([null, "1"]);
    });

    test("R-93 setMediaPreferences on the first connect, with supportsRecovery and the configured autoAccept; a refused recovery attempt sends only recoverSession (the one other case is R-43)", async () => {
      signaling.disconnect();
      await establish({ autoAccept: false });
      gateway.answer = (method) => (method === "recoverSession" ? Promise.resolve({ recovered: false }) : Promise.resolve({}));
      gateway.clients[0].drop(1006);
      gateway.clients[1].open();
      await jest.advanceTimersByTimeAsync(P);
      gateway.clients[2].open();
      await flush();

      expect(gateway.clients[0].calls[0]).toEqual({ method: "setMediaPreferences", params: { protocol: "WEBRTC", autoAccept: false, supportsRecovery: true } });
      for (const attempt of gateway.clients.slice(1)) {
        expect(attempt.calls.map((call: any) => call.method)).toEqual(["recoverSession"]);
        expect(attempt.calls[0].params.autoAccept).toBe(false);
      }
    });

    test("R-94 the endpoint token appears in no log line, at any level, on the first connect or a REC", async () => {
      signaling.disconnect();
      const logged: any[] = [];
      const capture = (...args: any[]) => logged.push(args);
      logger.on("log", capture);
      try {
        gateway.answer = (method) => (method === "recoverSession" ? Promise.resolve({ recovered: false }) : Promise.resolve({}));
        await establish();
        gateway.clients[0].drop(1006);
        gateway.clients[1].open();
        await flush();
      } finally {
        logger.removeListener("log", capture);
      }

      const text = JSON.stringify([...logged, ...(console.log as jest.Mock).mock.calls]);
      expect(text).toContain("recover=1");
      expect(text).toContain("endpointToken=<redacted>");
      expect(text).not.toContain("secret-token");
    });

    test("R-95 the window and pause default to 60 s and 1 s, and configured values are honoured", async () => {
      expect([W, P]).toEqual([60000, 1000]);
      signaling.disconnect();
      await establish({ recoveryWindowMs: 3000, recoveryAttemptIntervalMs: 500 });

      gateway.clients[0].drop(1006);
      while (!eventNames().includes("fatalError")) {
        lastClient().fail("network down");
        await jest.advanceTimersByTimeAsync(500);
      }

      // Attempts start at 0, 500, ... 2500 ms; at 3000 ms the session ends
      expect(recoverParams()).toEqual([null, "1", "2", "3", "4", "5", "6"]);
    });
  });
});
