// Session recovery end to end in the SDK: the real BandwidthRtc and Signaling, with only the JSON-RPC
// websocket client, RTCPeerConnection and MediaStream faked. A test drives each socket and decides which
// call streams the gateway's offers deliver. Test names start with a scenario id
// (R-nn), so the same scenario can be found across the SDKs' tests.
type FakeTrackSpec = { streamId: string; trackId: string; mid?: string; reuse?: boolean };

const mockGateway = {
  clients: [] as any[],
  // Call streams the first subscribe offer on a socket delivers, as ontrack events
  subscribeTracks: [] as FakeTrackSpec[],
  // Call streams a later subscribe re-offer ("v=0 subscribe-reoffer") delivers; reuse delivers the
  // connection's existing track object again, as a duplicate
  reofferTracks: [] as FakeTrackSpec[],
  // Call streams a later subscribe re-offer takes away: their m-section goes inactive, so the browser
  // removes their tracks. Like a browser applying a remote description, removals come before new tracks.
  reofferRemoves: [] as string[],
  recoverResult: { recovered: true } as any,
  // When set, recoverSession is answered with this JSON-RPC error instead
  recoverError: undefined as any,
  // Caller details (trackMetadata, streamMetadata) the subscribe offer inside a setMediaPreferences or
  // recoverSession answer carries
  answerOfferDetails: {} as any,
  // State new peer connections report
  peerState: "connected",
  // The next first subscribe offer cannot be applied
  failSubscribeOffer: false,
  // offerSdp from the SDK is refused
  failOfferSdp: false,
  // setMediaPreferences (the setup request) is answered with an error
  failSetup: false,
  // Calls left unanswered until their socket goes away: a method, or "answerSdp:<peerType>"
  unanswered: new Set<string>(),
  // Calls answered only when the test releases them: a method, or "answerSdp:<peerType>"
  held: new Set<string>(),
  releases: [] as (() => void)[],
  // close() is called on a socket whose close event never arrives (a dead network): its pending calls
  // stay pending unless the SDK ends them itself
  closeEventLost: false,
};

jest.mock("./rpcClient", () => {
  const { EventEmitter } = require("events");
  class RpcTimeoutError extends Error {}
  class FakeRpcClient extends EventEmitter {
    ready = false;
    socket = {};
    calls: { method: string; params: any }[] = [];
    notifications: string[] = [];
    url: string;
    private pending: { method: string; reject: (error: Error) => void }[] = [];
    constructor(url: string) {
      super();
      this.url = url;
      mockGateway.clients.push(this);
    }
    setAutoReconnect() {}
    close() {
      this.ready = false;
      if (!mockGateway.closeEventLost) {
        this.failPending();
      }
    }
    // Like the real client's: every call still waiting fails at once with the error given for its method
    failPendingCalls(errorFor: (method: string) => Error) {
      const pending = this.pending;
      this.pending = [];
      pending.forEach(({ method, reject }) => reject(errorFor(method)));
    }
    notify(method: string) {
      this.notifications.push(method);
      return Promise.resolve();
    }
    call(method: string, params: any): Promise<any> {
      this.calls.push({ method, params });
      if (mockGateway.held.has(method) || mockGateway.held.has(`${method}:${params?.peerType}`)) {
        const answer =
          method === "recoverSession"
            ? { publishSdpOffer: { sdpOffer: "v=0 publish-offer" }, subscribeSdpOffer: { sdpOffer: "v=0 subscribe-offer" }, ...mockGateway.recoverResult }
            : {};
        return new Promise((resolve) => mockGateway.releases.push(() => resolve(answer)));
      }
      if (mockGateway.unanswered.has(method) || mockGateway.unanswered.has(`${method}:${params?.peerType}`)) {
        return new Promise((_, reject) => this.pending.push({ method, reject }));
      }
      const offers = {
        publishSdpOffer: { sdpOffer: "v=0 publish-offer" },
        subscribeSdpOffer: { sdpOffer: "v=0 subscribe-offer", ...mockGateway.answerOfferDetails },
      };
      if (method === "setMediaPreferences") {
        return mockGateway.failSetup ? Promise.reject({ code: -32000, message: "setup refused" }) : Promise.resolve(offers);
      }
      if (method === "recoverSession") {
        return mockGateway.recoverError ? Promise.reject(mockGateway.recoverError) : Promise.resolve({ ...offers, ...mockGateway.recoverResult });
      }
      if (method === "offerSdp") {
        return mockGateway.failOfferSdp
          ? Promise.reject({ code: -32000, message: "peer not ready for sdp offers" })
          : Promise.resolve({ sdpAnswer: "v=0 answer" });
      }
      if (method === "hangupConnection") {
        return Promise.resolve({ result: "hungup" });
      }
      if (method === "requestOutboundConnection") {
        return Promise.resolve({ accepted: true });
      }
      return Promise.resolve({});
    }
    private failPending() {
      const pending = this.pending;
      this.pending = [];
      pending.forEach(({ reject }) => reject(new Error("websocket closed before reply")));
    }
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

import { BandwidthRtc } from "./bandwidthRtc";
import { DEFAULT_RECOVERY_WINDOW_MS } from "./signaling";
import WrapperBandwidthRtc from "../bandwidthRtc";
import { AudioLevel, BandwidthRtcError, BandwidthRtcErrorCode, EndpointType } from "../types";
import { MockAudioContext } from "../mocks";
import logger from "../logging";

class FakeMediaStream {
  id: string;
  private tracks: any[];
  onremovetrack?: (event: any) => void;
  constructor(id: string, tracks: any[] = []) {
    this.id = id;
    this.tracks = [...tracks];
  }
  getTracks() {
    return [...this.tracks];
  }
  getAudioTracks() {
    return this.tracks.filter((track) => track.kind === "audio");
  }
  getVideoTracks() {
    return this.tracks.filter((track) => track.kind === "video");
  }
  addTrack(track: any) {
    // Like Chrome: a track whose id the stream already holds is ignored
    if (!this.tracks.some((t) => t.id === track.id)) {
      this.tracks.push(track);
    }
  }
  removeTrack(track: any) {
    this.tracks = this.tracks.filter((t) => t !== track);
  }
}
(global as any).MediaStream = FakeMediaStream;

const peerConnections: any[] = [];
class FakePeerConnection {
  closed = false;
  connectionState = mockGateway.peerState;
  transceivers: any[] = [];
  // Remote tracks and streams this connection delivered; like a browser's, the tracks end when it closes
  remoteTracks: any[] = [];
  remoteStreams: FakeMediaStream[] = [];
  ontrack?: (event: any) => void;
  ondatachannel?: (event: any) => void;
  onconnectionstatechange?: (event: any) => void;
  constructor() {
    peerConnections.push(this);
  }
  close() {
    this.closed = true;
    this.connectionState = "closed";
    this.remoteTracks.forEach((track) => (track.readyState = "ended"));
  }
  async setRemoteDescription(description: { type: string; sdp: string }) {
    if (description.sdp === "v=0 subscribe-offer" && mockGateway.failSubscribeOffer) {
      throw new Error("Failed to set remote offer sdp");
    }
    if (description.sdp === "v=0 subscribe-reoffer") {
      for (const streamId of mockGateway.reofferRemoves) {
        this.endCall(streamId);
      }
    }
    const specs =
      description.sdp === "v=0 subscribe-offer" ? mockGateway.subscribeTracks : description.sdp === "v=0 subscribe-reoffer" ? mockGateway.reofferTracks : [];
    // Like a browser, fire ontrack before the promise resolves
    for (const spec of specs) {
      const existing = spec.reuse ? this.remoteTracks.find((t) => t.id === spec.trackId) : undefined;
      const track = existing ?? { id: spec.trackId, kind: "audio", readyState: "live" };
      if (!existing) {
        this.remoteTracks.push(track);
      }
      let stream = this.remoteStreams.find((s) => s.id === spec.streamId);
      if (!stream) {
        stream = new FakeMediaStream(spec.streamId, [track]);
        this.remoteStreams.push(stream);
      }
      this.ontrack?.({ track, streams: [stream], transceiver: { mid: spec.mid ?? null } });
    }
  }
  async setLocalDescription() {}
  async createAnswer() {
    return { type: "answer", sdp: "v=0 answer" };
  }
  async createOffer() {
    return { type: "offer", sdp: "v=0 offer" };
  }
  addTransceiver(track: any, init: any) {
    const transceiver = {
      track,
      streams: init.streams,
      sender: { dtmf: { canInsertDTMF: true, insertDTMF: jest.fn(), addEventListener: jest.fn() }, track },
      setCodecPreferences() {},
      stop() {},
    };
    this.transceivers.push(transceiver);
    return transceiver;
  }
  getTransceivers() {
    return this.transceivers;
  }
  getReceivers() {
    return this.remoteTracks.map((track) => ({ track }));
  }
  removeTrack() {}
  // Test helper: the gateway ended a call, so the browser removes its track from the stream
  endCall(streamId: string) {
    const stream = this.remoteStreams.find((s) => s.id === streamId)!;
    for (const track of stream.getTracks()) {
      stream.removeTrack(track);
      stream.onremovetrack?.({ track });
    }
  }
  // Test helper: the connection's state changes, as the browser reports it
  setState(state: string) {
    this.connectionState = state;
    return this.onconnectionstatechange?.({ target: this });
  }
}
(global as any).RTCPeerConnection = FakePeerConnection;

const W = DEFAULT_RECOVERY_WINDOW_MS;
const P = 1_000;
const flush = () => jest.advanceTimersByTimeAsync(0);
const lastClient = () => mockGateway.clients[mockGateway.clients.length - 1];
const recoverParam = (client: any) => new URL(client.url).searchParams.get("recover");
const methods = (client: any) => client.calls.map((call: any) => call.method);
// The two most recent peer connections: [publishing, subscribing]
const currentPeers = () => peerConnections.slice(-2);
// Captures how a promise settles as soon as it is made, so a rejection that comes first is not unhandled
const settled = (promise: Promise<any>): Promise<{ value?: any; error?: any }> =>
  promise.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
// An action made while the SDK is recovering fails at once with this error, and is never sent
const RECOVERING = "Not connected: recovering";
const expectRecovering = (outcome: { value?: any; error?: any }) => {
  expect(outcome.error).toBeInstanceOf(BandwidthRtcError);
  expect(outcome.error.message).toBe(RECOVERING);
};
const localTrack = (id: string) => ({ id, kind: "audio", readyState: "live", enabled: true, stop: jest.fn() });

describe("bandwidthRtcV1 session recovery", () => {
  let brtc: BandwidthRtc;
  let available: jest.Mock;
  let unavailable: jest.Mock;
  let recovered: jest.Mock;
  let onError: jest.Mock;
  let onReady: jest.Mock;
  let getUserMedia: jest.Mock;
  let revision: number;

  async function connect(options: object = {}) {
    const connecting = brtc.connect({ endpointToken: "t" }, options);
    lastClient().open();
    await flush();
    lastClient().emit("ready", {});
    await connecting;
    await flush();
  }

  // The current socket is lost; the next attempt opens and the gateway answers recoverSession
  async function loseAndRecover() {
    lastClient().drop(1006);
    lastClient().open();
    await flush();
  }

  async function reoffer(tracks: FakeTrackSpec[], trackMetadata?: object) {
    mockGateway.reofferTracks = tracks;
    lastClient().emit("sdpOffer", { sdpOffer: "v=0 subscribe-reoffer", sdpRevision: ++revision, trackMetadata });
    await flush();
  }

  // Fails every recovery attempt as it starts, until the session ends for good
  async function failEveryAttempt() {
    while (onError.mock.calls.length === 0) {
      lastClient().fail("network down");
      await jest.advanceTimersByTimeAsync(P);
    }
  }

  // Connected again, in two calls (call-1 and call-2)
  async function connectInTwoCalls() {
    brtc.disconnect();
    available.mockClear();
    mockGateway.subscribeTracks = [
      { streamId: "call-1", trackId: "a-1", mid: "1" },
      { streamId: "call-2", trackId: "b-1", mid: "2" },
    ];
    await connect();
  }

  async function publishLocal(id: string) {
    const local = new FakeMediaStream(id, [localTrack(`mic-${id}`)]);
    await brtc.publish(local as any);
    return local;
  }

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(logger, "error").mockImplementation(() => {});
    mockGateway.clients.length = 0;
    mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-old", mid: "1" }];
    mockGateway.reofferTracks = [];
    mockGateway.reofferRemoves = [];
    mockGateway.recoverResult = { recovered: true };
    mockGateway.recoverError = undefined;
    mockGateway.answerOfferDetails = {};
    mockGateway.peerState = "connected";
    mockGateway.failSubscribeOffer = false;
    mockGateway.failOfferSdp = false;
    mockGateway.failSetup = false;
    mockGateway.unanswered.clear();
    mockGateway.held.clear();
    mockGateway.releases.length = 0;
    mockGateway.closeEventLost = false;
    peerConnections.length = 0;
    revision = 0;
    getUserMedia = jest.fn();
    Object.defineProperty(global, "navigator", { value: { mediaDevices: { getUserMedia } }, writable: true });

    brtc = new BandwidthRtc();
    available = jest.fn();
    unavailable = jest.fn();
    recovered = jest.fn();
    onError = jest.fn();
    onReady = jest.fn();
    brtc.onStreamAvailable(available);
    brtc.onStreamUnavailable(unavailable);
    brtc.onStreamRecovered(recovered);
    brtc.onError(onError);
    brtc.onReady(onReady);

    await connect();
  });

  afterEach(() => {
    brtc.disconnect();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const appStreamOf = (callIndex = 0) => available.mock.calls[callIndex][0].mediaStream;

  describe("what starts a recovery (detectors in the SDK)", () => {
    test("R-09 no gateway heartbeat on a data channel for H, after one was received, starts REC(1)", async () => {
      const [publishing] = currentPeers();
      const channel = { label: "__heartbeat__", readyState: "open", send: jest.fn(), onmessage: undefined as any };
      publishing.ondatachannel({ channel });
      for (let i = 0; i < 10; i++) {
        channel.onmessage({ data: "PING" });
        await jest.advanceTimersByTimeAsync(3000);
      }
      expect(mockGateway.clients).toHaveLength(1);

      channel.onmessage({ data: "PING" });
      await jest.advanceTimersByTimeAsync(9999);
      expect(mockGateway.clients).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(1);

      expect(mockGateway.clients).toHaveLength(2);
      expect(recoverParam(lastClient())).toBe("1");
    });

    test("R-10 a gateway that never sends a heartbeat never starts a recovery", async () => {
      const [publishing] = currentPeers();
      publishing.ondatachannel({ channel: { label: "__heartbeat__", readyState: "open", send: jest.fn() } });

      await jest.advanceTimersByTimeAsync(60_000);

      expect(mockGateway.clients).toHaveLength(1);
    });

    test("R-11 a peer connection that fails while the socket is alive starts REC(1), without a leave", async () => {
      const [, subscribing] = currentPeers();

      await subscribing.setState("failed");

      expect(mockGateway.clients[0].notifications).not.toContain("leave");
      expect(recoverParam(lastClient())).toBe("1");
    });

    test("R-12 ICE disconnected that returns to connected by itself changes nothing the app can see", async () => {
      const [, subscribing] = currentPeers();

      await subscribing.setState("disconnected");
      await jest.advanceTimersByTimeAsync(5000);
      await subscribing.setState("connected");

      expect(mockGateway.clients).toHaveLength(1);
      expect([available.mock.calls.length, unavailable.mock.calls.length, recovered.mock.calls.length, onError.mock.calls.length]).toEqual([1, 0, 0, 0]);
    });
  });

  describe("a recovery that succeeds on the first attempt", () => {
    test("R-20 idle with nothing published: empty recoverSession lists and no offerSdp", async () => {
      mockGateway.subscribeTracks = [];
      brtc.disconnect();
      available.mockClear();
      await connect();

      await loseAndRecover();

      expect(lastClient().calls[0].params).toEqual({ attempt: 1, autoAccept: true, publishStreamIds: [], subscribeStreams: [] });
      expect(methods(lastClient())).not.toContain("offerSdp");
      expect([available, unavailable, recovered].map((m) => m.mock.calls.length)).toEqual([0, 0, 0]);
    });

    test("R-21 idle with one stream published: its id is presented and re-offered with the captured track", async () => {
      mockGateway.subscribeTracks = [];
      brtc.disconnect();
      available.mockClear();
      await connect();
      const local = await publishLocal("local-1");
      const micTrack = local.getTracks()[0];

      await loseAndRecover();

      expect(lastClient().calls[0].params.publishStreamIds).toEqual(["local-1"]);
      expect(methods(lastClient()).filter((m: string) => m === "offerSdp")).toHaveLength(1);
      expect(currentPeers()[0].transceivers.map((t: any) => [t.track, t.streams[0]])).toEqual([[micTrack, local]]);
      expect(local.getTracks()).toEqual([micTrack]);
      expect(getUserMedia).not.toHaveBeenCalled();
      expect([available, unavailable, recovered].map((m) => m.mock.calls.length)).toEqual([0, 0, 0]);
    });

    // The proof the facade holds: a session in a call, with a remote and a published stream, loses its
    // connection and recovers on new peers. The application sees nothing but onStreamRecovered.
    test("R-22 PROOF: an endpoint in a call recovers on new peers with no redundant stream events", async () => {
      const local = await publishLocal("local-1");
      const micTrack = local.getTracks()[0];
      expect(available).toHaveBeenCalledTimes(1);
      const appStream = appStreamOf();
      const oldTrack = appStream.getTracks()[0];
      const [, oldSubscribing] = currentPeers();
      // Whether the application's stream still held a live track at the moment the old peer closed
      let liveTrackWhenOldPeerClosed: boolean | undefined;
      const close = oldSubscribing.close.bind(oldSubscribing);
      oldSubscribing.close = () => {
        liveTrackWhenOldPeerClosed = appStream.getTracks().some((track: any) => track.readyState === "live");
        close();
      };
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];

      await loseAndRecover();

      expect(lastClient().calls[0].params).toEqual({
        attempt: 1,
        autoAccept: true,
        publishStreamIds: ["local-1"],
        subscribeStreams: [{ streamId: "call-1", mid: "1" }],
      });
      expect(available).toHaveBeenCalledTimes(1);
      expect(unavailable).not.toHaveBeenCalled();
      expect(recovered).toHaveBeenCalledTimes(1);
      expect(recovered.mock.calls[0][0]).toEqual({ streamId: "call-1", mediaStream: appStream, trackIds: { "track-old": "track-new" } });
      expect(recovered.mock.calls[0][0].mediaStream).toBe(appStream);
      const [newPublishing, newSubscribing] = currentPeers();
      expect(newSubscribing).not.toBe(oldSubscribing);
      expect(oldSubscribing.closed).toBe(true);
      expect(appStream.id).toBe("call-1");
      expect(appStream.getTracks()).toEqual([newSubscribing.remoteTracks[0]]);
      expect(appStream.getTracks()[0].readyState).toBe("live");
      expect(oldTrack.readyState).toBe("ended");
      expect(liveTrackWhenOldPeerClosed).toBe(true);
      expect(newPublishing.transceivers.map((t: any) => t.track)).toEqual([micTrack]);
      expect(methods(lastClient()).filter((m: string) => m === "offerSdp")).toHaveLength(1);
      expect(getUserMedia).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(onReady).toHaveBeenCalledTimes(1);
    });

    test("R-23 several remote and published streams: one streamRecovered each, same objects, one offerSdp", async () => {
      brtc.disconnect();
      available.mockClear();
      mockGateway.subscribeTracks = [
        { streamId: "call-1", trackId: "a-1", mid: "1" },
        { streamId: "call-2", trackId: "b-1", mid: "2" },
      ];
      await connect();
      await publishLocal("local-1");
      await publishLocal("local-2");
      const [first, second] = [appStreamOf(0), appStreamOf(1)];
      mockGateway.subscribeTracks = [
        { streamId: "call-1", trackId: "a-2", mid: "1" },
        { streamId: "call-2", trackId: "b-2", mid: "2" },
      ];

      await loseAndRecover();

      expect(lastClient().calls[0].params.publishStreamIds).toEqual(["local-1", "local-2"]);
      expect(available).toHaveBeenCalledTimes(2);
      expect(unavailable).not.toHaveBeenCalled();
      expect(recovered.mock.calls.map(([event]) => [event.streamId, event.mediaStream])).toEqual([
        ["call-1", first],
        ["call-2", second],
      ]);
      expect(methods(lastClient()).filter((m: string) => m === "offerSdp")).toHaveLength(1);
    });

    test("R-24 the call ended during the outage: one streamUnavailable after the recovery completes", async () => {
      const appStream = appStreamOf();
      mockGateway.subscribeTracks = [];
      mockGateway.peerState = "connecting";

      await loseAndRecover();
      expect(unavailable).not.toHaveBeenCalled();
      await Promise.all(currentPeers().map((pc) => pc.setState("connected")));

      expect(unavailable).toHaveBeenCalledTimes(1);
      expect(unavailable.mock.calls[0][0].mediaStream).toBe(appStream);
      expect(recovered).not.toHaveBeenCalled();
    });

    test("R-25 two call streams, one survives and one ended during the outage", async () => {
      brtc.disconnect();
      available.mockClear();
      mockGateway.subscribeTracks = [
        { streamId: "call-1", trackId: "a-1", mid: "1" },
        { streamId: "call-2", trackId: "b-1", mid: "2" },
      ];
      await connect();
      const [survivor, ended] = [appStreamOf(0), appStreamOf(1)];
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "a-2", mid: "1" }];

      await loseAndRecover();

      expect(recovered.mock.calls.map(([event]) => event.mediaStream)).toEqual([survivor]);
      expect(unavailable.mock.calls.map(([event]) => event.mediaStream)).toEqual([ended]);
      expect(available).toHaveBeenCalledTimes(2);
    });

    test("R-78 disconnect() from inside a recovery's onStreamUnavailable: the rest of that recovery's callbacks are not delivered", async () => {
      brtc.disconnect();
      available.mockClear();
      mockGateway.subscribeTracks = [
        { streamId: "call-1", trackId: "a-1", mid: "1" },
        { streamId: "call-2", trackId: "b-1", mid: "2" },
      ];
      await connect();
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "a-2", mid: "1" }];
      unavailable.mockImplementation(() => brtc.disconnect());

      await loseAndRecover();

      expect(unavailable).toHaveBeenCalledTimes(1);
      expect(recovered).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    });

    test("R-78 disconnect() from inside a recovery's onStreamRecovered: the other streams' onStreamRecovered is not delivered", async () => {
      brtc.disconnect();
      available.mockClear();
      mockGateway.subscribeTracks = [
        { streamId: "call-1", trackId: "a-1", mid: "1" },
        { streamId: "call-2", trackId: "b-1", mid: "2" },
      ];
      await connect();
      mockGateway.subscribeTracks = [
        { streamId: "call-1", trackId: "a-2", mid: "1" },
        { streamId: "call-2", trackId: "b-2", mid: "2" },
      ];
      recovered.mockImplementation(() => brtc.disconnect());

      await loseAndRecover();

      expect(recovered).toHaveBeenCalledTimes(1);
      expect(unavailable).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    });

    test("R-22 a new call delivered on the previous call's receiver (the same track object and id) is presented once and recovers like any other", async () => {
      // A browser keeps one receiver track per transceiver: when the gateway reuses an ended call's
      // m-section for the next call, the new call's stream holds the old call's track, id and all
      const [, subscribing] = currentPeers();
      const call1 = appStreamOf();
      subscribing.endCall("call-1");
      expect(unavailable.mock.calls.map(([event]) => event.mediaStream)).toEqual([call1]);

      // The details come under the stream id: the receiver's track keeps the old id, and finding the
      // offered track id through the offer's SDP is covered by the caller-details tests
      mockGateway.reofferTracks = [{ streamId: "call-2", trackId: "track-old", mid: "1", reuse: true }];
      lastClient().emit("sdpOffer", { sdpOffer: "v=0 subscribe-reoffer", sdpRevision: ++revision, streamMetadata: { "call-2": { from: "+15550002222" } } });
      await flush();
      expect(available).toHaveBeenCalledTimes(2);
      const call2 = appStreamOf(1);
      expect(call2.id).toBe("call-2");
      expect(call2.getTracks().map((t: any) => t.id)).toEqual(["track-old"]);
      expect(available.mock.calls[1][0]).toMatchObject({ from: "+15550002222" });

      mockGateway.subscribeTracks = [{ streamId: "call-2", trackId: "t-2-new", mid: "1" }];
      await loseAndRecover();

      expect(recovered.mock.calls.map(([event]) => [event.streamId, event.mediaStream, event.trackIds])).toEqual([
        ["call-2", call2, { "track-old": "t-2-new" }],
      ]);
      expect(call2.getTracks().map((t: any) => [t.id, t.readyState])).toEqual([["t-2-new", "live"]]);
      expect([available, unavailable].map((m) => m.mock.calls.length)).toEqual([2, 1]);
      expect(lastClient().calls[0].params.subscribeStreams).toEqual([{ streamId: "call-2", mid: "1" }]);
    });

    describe("R-100 (b) a call the recovery brought back, then removed by the next offer of the same rebuild, ended", () => {
      // The recovery's offer brings call 1 back on the new peers, which are still connecting; the next
      // offer on the recovery socket removes call 1 and adds call 2. Then the peers connect.
      // onUnavailable runs inside the app's onStreamUnavailable, after it is logged
      async function bringBackThenRemove(onUnavailable: () => void = () => undefined) {
        const log: string[] = [];
        available.mockImplementation((event: any) => log.push(`available ${event.mediaStream.id}`));
        unavailable.mockImplementation((event: any) => {
          log.push(`unavailable ${event.mediaStream.id}`);
          onUnavailable();
        });
        recovered.mockImplementation((event: any) => log.push(`recovered ${event.streamId}`));
        brtc.onReconnected(() => log.push("reconnected"));
        mockGateway.peerState = "connecting";
        mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
        await loseAndRecover();
        expect((brtc as any).signaling.isRebuilding).toBe(true);

        await reoffer([{ streamId: "call-2", trackId: "t-2", mid: "2" }], { "t-2": { from: "+15550002222" } });
        currentPeers()[1].endCall("call-1");
        await flush();
        return {
          log,
          complete: async () => {
            for (const pc of currentPeers()) {
              await pc.setState("connected");
            }
            await flush();
          },
        };
      }

      test("R-100 (b) its streamUnavailable comes in the completion batch, before onReconnected, with no streamRecovered; an action made inside it is sent", async () => {
        let fromUnavailable: Promise<{ value?: any; error?: any }> | undefined;
        const { log, complete } = await bringBackThenRemove(() => {
          fromUnavailable = settled(brtc.requestOutboundConnection("+15557654321", EndpointType.PHONE_NUMBER));
        });
        expect(log).toEqual([]);

        await complete();

        expect(log).toEqual(["unavailable call-1", "reconnected", "available call-2"]);
        expect(await fromUnavailable).toEqual({ value: { accepted: true } });
        expect((brtc as any).remoteStreams.holdsStream("call-1")).toBe(false);
      });

      test("R-100 (b) R-132 a throwing onStreamUnavailable for it does not skip onReconnected or the new call", async () => {
        const { log, complete } = await bringBackThenRemove(() => {
          throw new Error("application bug");
        });

        await complete();

        expect(log).toEqual(["unavailable call-1", "reconnected", "available call-2"]);
      });

      test("R-100 (b) R-122 the recovery then fails: its streamUnavailable comes once, before the terminal error", async () => {
        const { log } = await bringBackThenRemove();
        await currentPeers()[1].setState("failed");
        await jest.advanceTimersByTimeAsync(P);
        for (let i = 0; i <= W / P + 2 && onError.mock.calls.length === 0; i++) {
          lastClient().fail("network down");
          await jest.advanceTimersByTimeAsync(P);
        }

        expect(log).toEqual(["unavailable call-1"]);
        expect(unavailable.mock.invocationCallOrder[0]).toBeLessThan(onError.mock.invocationCallOrder[0]);
        expect(onError).toHaveBeenCalledTimes(1);
      });
    });

    test("R-100 a subscribe re-offer that arrives while the recovered session's subscribing connection is still being set up is applied to it once it is", async () => {
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      mockGateway.held.add("answerSdp:subscribe");
      lastClient().drop(1006);
      const attempt = lastClient();
      attempt.open();
      await flush();
      expect(mockGateway.releases).toHaveLength(1);

      // The gateway's next offer, a new call, before its answer to the rebuild's subscribe offer is back
      mockGateway.reofferTracks = [{ streamId: "call-2", trackId: "t-2", mid: "2" }];
      attempt.emit("sdpOffer", { sdpOffer: "v=0 subscribe-reoffer", sdpRevision: 1, trackMetadata: { "t-2": { from: "+15550002222" } } });
      await flush();
      mockGateway.held.clear();
      mockGateway.releases.forEach((release) => release());
      await flush();

      const subscribeAnswers = attempt.calls.filter((call: any) => call.method === "answerSdp" && call.params.peerType === "subscribe");
      expect(subscribeAnswers).toHaveLength(2);
      expect(available.mock.calls.map(([event]) => [event.mediaStream.id, event.from])).toEqual([
        ["call-1", undefined],
        ["call-2", "+15550002222"],
      ]);
      expect(recovered).toHaveBeenCalledTimes(1);
      expect((brtc as any).signaling.isRecovering).toBe(false);
    });

    test("R-102 the recovery completes only once a gateway offer of the recovery round has been applied: streamRecovered waits for its answer", async () => {
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      mockGateway.peerState = "connecting";
      await loseAndRecover();
      const attempt = lastClient();
      const [publishing, subscribing] = currentPeers();

      // The gateway's next offer, whose answer is still on its way when both new peers connect
      mockGateway.held.add("answerSdp:subscribe");
      mockGateway.reofferTracks = [{ streamId: "call-2", trackId: "t-2", mid: "2" }];
      attempt.emit("sdpOffer", { sdpOffer: "v=0 subscribe-reoffer", sdpRevision: 1 });
      await flush();
      expect(mockGateway.releases).toHaveLength(1);
      await publishing.setState("connected");
      await subscribing.setState("connected");
      await flush();
      expect(recovered).not.toHaveBeenCalled();
      expect((brtc as any).signaling.isRebuilding).toBe(true);

      mockGateway.held.clear();
      mockGateway.releases.forEach((release) => release());
      await flush();

      expect(recovered).toHaveBeenCalledTimes(1);
      expect((brtc as any).signaling.isRecovering).toBe(false);
    });

    test("R-78 an offer waiting for the new peers when the app disconnects is discarded quietly", async () => {
      mockGateway.held.add("answerSdp:subscribe");
      lastClient().drop(1006);
      const attempt = lastClient();
      attempt.open();
      await flush();
      mockGateway.reofferTracks = [{ streamId: "call-2", trackId: "t-2", mid: "2" }];
      attempt.emit("sdpOffer", { sdpOffer: "v=0 subscribe-reoffer", sdpRevision: 1 });
      await flush();
      const answersBefore = methods(attempt).filter((m: string) => m === "answerSdp").length;

      brtc.disconnect();
      mockGateway.held.clear();
      mockGateway.releases.forEach((release) => release());
      await jest.advanceTimersByTimeAsync(W);

      expect(methods(attempt).filter((m: string) => m === "answerSdp")).toHaveLength(answersBefore);
      expect([available, unavailable, recovered, onError].map((m) => m.mock.calls.length)).toEqual([1, 0, 0, 0]);
    });

    test("R-103 on a first connect, a subscribe offer that arrives while the subscribing connection is still being set up is applied to it once it is", async () => {
      brtc.disconnect();
      available.mockClear();
      mockGateway.subscribeTracks = [];
      mockGateway.held.add("answerSdp:subscribe");
      const connecting = brtc.connect({ endpointToken: "t" });
      const socket = lastClient();
      socket.open();
      await flush();
      socket.emit("ready", {});
      await connecting;
      expect(mockGateway.releases).toHaveLength(1);

      mockGateway.reofferTracks = [{ streamId: "call-2", trackId: "t-2", mid: "2" }];
      socket.emit("sdpOffer", { sdpOffer: "v=0 subscribe-reoffer", sdpRevision: 1, trackMetadata: { "t-2": { from: "+15550002222" } } });
      await flush();
      mockGateway.held.clear();
      mockGateway.releases.forEach((release) => release());
      await flush();

      const subscribeAnswers = socket.calls.filter((call: any) => call.method === "answerSdp" && call.params.peerType === "subscribe");
      expect(subscribeAnswers).toHaveLength(2);
      expect(available.mock.calls.map(([event]) => [event.mediaStream.id, event.from])).toEqual([["call-2", "+15550002222"]]);
    });

    test("R-101 a publish offer that arrives while the recovered session's publishing connection is still being set up is applied to it once it is", async () => {
      mockGateway.held.add("answerSdp:publish");
      lastClient().drop(1006);
      const attempt = lastClient();
      attempt.open();
      await flush();
      expect(mockGateway.releases).toHaveLength(1);

      attempt.emit("sdpOffer", { sdpOffer: "v=0 publish-reoffer", sdpRevision: 1, peerType: "publish" });
      await flush();
      mockGateway.held.clear();
      mockGateway.releases.forEach((release) => release());
      await flush();

      const publishAnswers = attempt.calls.filter((call: any) => call.method === "answerSdp" && call.params.peerType === "publish");
      expect(publishAnswers).toHaveLength(2);
      expect(recovered).toHaveBeenCalledTimes(1);
    });

    test("R-26 the gateway brings back a different call: the missing one ends, the new one is available", async () => {
      const appStream = appStreamOf();
      mockGateway.subscribeTracks = [{ streamId: "call-9", trackId: "t-9", mid: "1" }];

      await loseAndRecover();

      expect(unavailable.mock.calls.map(([event]) => event.mediaStream)).toEqual([appStream]);
      expect(available).toHaveBeenCalledTimes(2);
      expect(appStreamOf(1).id).toBe("call-9");
      expect(appStreamOf(1)).not.toBe(appStream);
      expect(recovered).not.toHaveBeenCalled();
    });

    test("R-124 R-26 the order at completion: the lost call's streamUnavailable, the survivor's streamRecovered, onReconnected, then the new call's streamAvailable", async () => {
      await connectInTwoCalls();
      const log: string[] = [];
      available.mockImplementation((event: any) => log.push(`available ${event.mediaStream.id} ${event.from}`));
      unavailable.mockImplementation((event: any) => log.push(`unavailable ${event.mediaStream.id}`));
      recovered.mockImplementation((event: any) => log.push(`recovered ${event.streamId}`));
      brtc.onReconnected(() => log.push(`reconnected recovering=${(brtc as any).signaling.isRecovering}`));
      mockGateway.subscribeTracks = [
        { streamId: "call-1", trackId: "a-2", mid: "1" },
        { streamId: "call-9", trackId: "t-9", mid: "3" },
      ];
      mockGateway.answerOfferDetails = { streamMetadata: { "call-9": { from: "+15550009999" } } };

      await loseAndRecover();

      expect(log).toEqual(["unavailable call-2", "recovered call-1", "reconnected recovering=false", "available call-9 +15550009999"]);
    });

    test("R-124 R-43 R-119 a call in the setup answer's offer after a method-not-found is announced after the batch and onReconnected", async () => {
      const log: string[] = [];
      available.mockImplementation((event: any) => log.push(`available ${event.mediaStream.id} ${event.from}`));
      unavailable.mockImplementation((event: any) => log.push(`unavailable ${event.mediaStream.id}`));
      brtc.onReconnected(() => log.push("reconnected"));
      mockGateway.recoverError = { code: -32601, message: "method not found" };
      mockGateway.subscribeTracks = [{ streamId: "call-9", trackId: "t-9", mid: "1" }];
      mockGateway.answerOfferDetails = { trackMetadata: { "t-9": { from: "+15550009999" } } };

      await loseAndRecover();

      expect(methods(lastClient()).slice(0, 2)).toEqual(["recoverSession", "setMediaPreferences"]);
      expect(log).toEqual(["unavailable call-1", "reconnected", "available call-9 +15550009999"]);
    });

    test("R-124 R-26 a call the recovery presents is not announced while the rebuilt peers connect; it is once they have", async () => {
      mockGateway.peerState = "connecting";
      mockGateway.subscribeTracks = [{ streamId: "call-9", trackId: "t-9", mid: "1" }];
      await loseAndRecover();
      expect([available, unavailable].map((m) => m.mock.calls.length)).toEqual([1, 0]);

      for (const pc of currentPeers()) {
        await pc.setState("connected");
      }
      await flush();

      expect([available, unavailable].map((m) => m.mock.calls.length)).toEqual([2, 1]);
      expect(appStreamOf(1).id).toBe("call-9");
      expect(unavailable.mock.invocationCallOrder[0]).toBeLessThan(available.mock.invocationCallOrder[1]);
    });

    test("R-124 an onReconnected that throws does not keep back the new call's announcement", async () => {
      brtc.onReconnected(() => {
        throw new Error("application bug");
      });
      mockGateway.subscribeTracks = [{ streamId: "call-9", trackId: "t-9", mid: "1" }];

      await loseAndRecover();

      expect(available).toHaveBeenCalledTimes(2);
      expect(appStreamOf(1).id).toBe("call-9");
    });

    test("R-123 (d) R-78 disconnect() from inside onReconnected: the new call's announcement is not delivered", async () => {
      brtc.onReconnected(() => brtc.disconnect());
      mockGateway.subscribeTracks = [{ streamId: "call-9", trackId: "t-9", mid: "1" }];

      await loseAndRecover();

      expect([available, unavailable].map((m) => m.mock.calls.length)).toEqual([1, 1]);
    });

    describe("caller details of a call the recovery or a setup presents", () => {
      const details = (index: number) => {
        const event = available.mock.calls[index][0];
        return [event.mediaStream.id, event.from, event.fromType, event.autoAccepted, event.tags];
      };
      const pending = () => [(brtc as any).subscribeTrackMetadata.size, (brtc as any).subscribeStreamMetadata?.size ?? 0];

      test("R-26 a call the recovery presents is announced with the caller details its recoverSession answer carries", async () => {
        mockGateway.subscribeTracks = [{ streamId: "call-9", trackId: "t-9", mid: "1" }];
        mockGateway.answerOfferDetails = { trackMetadata: { "t-9": { from: "+15550009999", fromType: "call", autoAccepted: true, tags: "t9" } } };

        await loseAndRecover();

        expect(available).toHaveBeenCalledTimes(2);
        expect(details(1)).toEqual(["call-9", "+15550009999", "call", true, "t9"]);
        expect(pending()).toEqual([0, 0]);
      });

      test("R-26 R-43 a call the setup on a gateway without recoverSession presents gets the details its setMediaPreferences answer carries", async () => {
        mockGateway.recoverError = { code: -32601, message: "method not found" };
        mockGateway.subscribeTracks = [{ streamId: "call-9", trackId: "t-9", mid: "1" }];
        mockGateway.answerOfferDetails = { trackMetadata: { "t-9": { from: "+15550009999", fromType: "call", autoAccepted: false } } };

        await loseAndRecover();

        expect(details(1)).toEqual(["call-9", "+15550009999", "call", false, undefined]);
      });

      test("R-119 a call carried by the setMediaPreferences answer's own subscribe offer is announced with its details", async () => {
        brtc.disconnect();
        available.mockClear();
        mockGateway.subscribeTracks = [{ streamId: "call-9", trackId: "t-9", mid: "1" }];
        mockGateway.answerOfferDetails = { trackMetadata: { "t-9": { from: "+15550009999", autoAccepted: false } } };

        await connect();

        expect(details(0)).toEqual(["call-9", "+15550009999", undefined, false, undefined]);
      });

      test("R-112 (a) details in both trackMetadata and streamMetadata: announced once, with them, nothing left pending", async () => {
        const meta = { from: "+15550002222", fromType: "call", autoAccepted: true, tags: "t2" };
        mockGateway.reofferTracks = [{ streamId: "call-2", trackId: "t-2", mid: "2" }];
        lastClient().emit("sdpOffer", {
          sdpOffer: "v=0 subscribe-reoffer",
          sdpRevision: 1,
          trackMetadata: { "t-2": meta },
          streamMetadata: { "call-2": meta },
        });
        await flush();

        expect(available).toHaveBeenCalledTimes(2);
        expect(details(1)).toEqual(["call-2", "+15550002222", "call", true, "t2"]);
        expect(pending()).toEqual([0, 0]);
      });

      test("R-112 (b) the two entries differ: streamMetadata wins", async () => {
        mockGateway.reofferTracks = [{ streamId: "call-2", trackId: "t-2", mid: "2" }];
        lastClient().emit("sdpOffer", {
          sdpOffer: "v=0 subscribe-reoffer",
          sdpRevision: 1,
          trackMetadata: { "t-2": { from: "+15550000000", autoAccepted: true } },
          streamMetadata: { "call-2": { from: "+15550002222", fromType: "call", autoAccepted: false } },
        });
        await flush();

        expect(details(1)).toEqual(["call-2", "+15550002222", "call", false, undefined]);
        expect(pending()).toEqual([0, 0]);
      });

      test("R-112 (c) no streamMetadata (a gateway that does not send it): the details come by track as before", async () => {
        mockGateway.reofferTracks = [{ streamId: "call-2", trackId: "t-2", mid: "2" }];
        lastClient().emit("sdpOffer", {
          sdpOffer: "v=0 subscribe-reoffer",
          sdpRevision: 1,
          trackMetadata: { "t-2": { from: "+15550002222", fromType: "call" } },
        });
        await flush();

        expect(details(1)).toEqual(["call-2", "+15550002222", "call", false, undefined]);
        expect(pending()).toEqual([0, 0]);
      });

      test("R-112 (d) the subscribe offer inside a recoverSession answer carries streamMetadata only: the call it presents gets those details", async () => {
        mockGateway.subscribeTracks = [{ streamId: "call-9", trackId: "t-9", mid: "1" }];
        mockGateway.answerOfferDetails = { streamMetadata: { "call-9": { from: "+15550009999", fromType: "endpoint", autoAccepted: true } } };

        await loseAndRecover();

        expect(details(1)).toEqual(["call-9", "+15550009999", "endpoint", true, undefined]);
        expect(pending()).toEqual([0, 0]);
      });
    });

    test("R-27 a duplicate offer for a stream already held causes no stream event", async () => {
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      await loseAndRecover();
      recovered.mockClear();

      await reoffer([{ streamId: "call-1", trackId: "track-new", mid: "1", reuse: true }]);

      expect([available, unavailable, recovered].map((m) => m.mock.calls.length)).toEqual([1, 0, 0]);
    });

    test("R-37 a replayed offer after a recovery, for a stream already held, is answered with no stream event, and the prompt is not presented again", async () => {
      brtc.disconnect();
      available.mockClear();
      mockGateway.subscribeTracks = [];
      await connect({ autoAccept: false });
      const prompt = { "t-1": { from: "+15550002222", autoAccepted: false } };
      await reoffer([{ streamId: "call-1", trackId: "t-1", mid: "1" }], prompt);
      expect(available).toHaveBeenCalledTimes(1);
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "t-2", mid: "1" }];
      await loseAndRecover();
      expect(recovered).toHaveBeenCalledTimes(1);
      const answersBefore = methods(lastClient()).filter((m: string) => m === "answerSdp").length;

      // The journal's offer again. For an m-section it already has, a browser keeps the receiver's track.
      await reoffer([{ streamId: "call-1", trackId: "t-2", mid: "1", reuse: true }], prompt);

      expect(methods(lastClient()).filter((m: string) => m === "answerSdp")).toHaveLength(answersBefore + 1);
      expect([available, unavailable, recovered].map((m) => m.mock.calls.length)).toEqual([1, 0, 1]);
    });

    test("R-38 an offer whose sdpRevision is not higher than the last one applied is dropped: no answer, no stream event", async () => {
      await reoffer([{ streamId: "call-2", trackId: "t-2", mid: "2" }]);
      expect(available).toHaveBeenCalledTimes(2);
      const answers = () => methods(lastClient()).filter((m: string) => m === "answerSdp").length;
      const answered = answers();

      // A second copy of the offer just applied, then an older revision after it
      mockGateway.reofferTracks = [{ streamId: "call-3", trackId: "t-3", mid: "3" }];
      lastClient().emit("sdpOffer", { sdpOffer: "v=0 subscribe-reoffer", sdpRevision: revision });
      await flush();
      lastClient().emit("sdpOffer", { sdpOffer: "v=0 subscribe-reoffer", sdpRevision: revision - 1 });
      await flush();

      expect(answers()).toBe(answered);
      expect([available, unavailable, recovered].map((m) => m.mock.calls.length)).toEqual([2, 0, 0]);
    });

    test("R-28 a republish that fails after recovery is one non-terminal error; the session stays up", async () => {
      await publishLocal("local-1");
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      mockGateway.failOfferSdp = true;

      await loseAndRecover();
      await jest.advanceTimersByTimeAsync(W * 2);

      expect(recovered).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0][0]).toMatchObject({ terminal: false, code: BandwidthRtcErrorCode.REPUBLISH_FAILED });
      expect(mockGateway.clients).toHaveLength(2);
      expect((brtc as any).signaling.isRecovering).toBe(false);
    });

    test("R-29 a held stream whose mid is unknown is not presented, so it ends after recovery", async () => {
      brtc.disconnect();
      available.mockClear();
      mockGateway.subscribeTracks = [
        { streamId: "call-1", trackId: "a-1", mid: "1" },
        { streamId: "call-x", trackId: "x-1" },
      ];
      await connect();
      const noMid = appStreamOf(1);
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "a-2", mid: "1" }];

      await loseAndRecover();

      expect(mockGateway.clients[mockGateway.clients.length - 1].calls[0].params.subscribeStreams).toEqual([{ streamId: "call-1", mid: "1" }]);
      expect(unavailable.mock.calls.map(([event]) => event.mediaStream)).toEqual([noMid]);
    });
  });

  describe("incoming-call prompt and outbound request", () => {
    async function promptPending() {
      brtc.disconnect();
      available.mockClear();
      mockGateway.subscribeTracks = [];
      await connect({ autoAccept: false });
      await reoffer([{ streamId: "call-1", trackId: "track-old", mid: "1" }], { "track-old": { from: "+15550001111", autoAccepted: false } });
      expect(available).toHaveBeenCalledTimes(1);
      expect(available.mock.calls[0][0].autoAccepted).toBe(false);
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      return appStreamOf();
    }

    test("R-30 a pending prompt survives a recovery: presented once in total, same stream", async () => {
      const appStream = await promptPending();

      await loseAndRecover();

      expect(available).toHaveBeenCalledTimes(1);
      expect(unavailable).not.toHaveBeenCalled();
      expect(recovered).toHaveBeenCalledTimes(1);
      expect(recovered.mock.calls[0][0].mediaStream).toBe(appStream);
    });

    test.each(["R-31", "R-64"])("%s accept during the recovery fails at once and is never sent; accept after the recovery goes out", async () => {
      await promptPending();
      lastClient().drop(1006);
      expectRecovering(await settled(brtc.acceptStream()));

      lastClient().open();
      await flush();
      expect(recovered).toHaveBeenCalledTimes(1);
      expect(methods(lastClient())).not.toContain("acceptStream");

      await brtc.acceptStream();
      expect(methods(lastClient()).filter((m: string) => m === "acceptStream")).toHaveLength(1);
    });

    test.each(["R-32", "R-65"])(
      "%s decline during the recovery fails at once and is never sent; decline after the recovery goes out, then the stream ends",
      async () => {
        const appStream = await promptPending();
        lastClient().drop(1006);
        expectRecovering(await settled(brtc.declineStream()));
        lastClient().open();
        await flush();
        expect(methods(lastClient())).not.toContain("declineStream");

        await brtc.declineStream();
        expect(methods(lastClient()).filter((m: string) => m === "declineStream")).toHaveLength(1);
        // The gateway ends the call and re-offers without its track
        currentPeers()[1].endCall("call-1");

        expect(unavailable).toHaveBeenCalledTimes(1);
        expect(unavailable.mock.calls[0][0].mediaStream).toBe(appStream);
      },
    );

    test("R-33 a prompt that timed out on the server during the outage ends after recovery", async () => {
      const appStream = await promptPending();
      mockGateway.subscribeTracks = [];

      await loseAndRecover();

      expect(unavailable.mock.calls.map(([event]) => event.mediaStream)).toEqual([appStream]);
      expect(recovered).not.toHaveBeenCalled();
    });

    test("R-34 a call that arrived during the outage is offered after recovery, once, still to be accepted", async () => {
      brtc.disconnect();
      available.mockClear();
      mockGateway.subscribeTracks = [];
      await connect({ autoAccept: false });

      await loseAndRecover();
      await reoffer([{ streamId: "call-2", trackId: "t-2", mid: "1" }], { "t-2": { from: "+15550002222", autoAccepted: false } });

      expect(available).toHaveBeenCalledTimes(1);
      expect(available.mock.calls[0][0]).toMatchObject({ autoAccepted: false, from: "+15550002222" });
    });

    test("R-124 R-34 a call offered before the recovery completes is announced once the recovery completes, after onReconnected; an accept made inside that announcement goes out", async () => {
      await publishLocal("local-1");
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      // The rebuilt peers stay "connecting", so the re-publish waits and the recovery cannot complete yet
      mockGateway.peerState = "connecting";
      const reconnected = jest.fn();
      brtc.onReconnected(reconnected);
      let accepting: Promise<{ value?: any; error?: any }> | undefined;
      available.mockImplementation((event: any) => {
        if (event.mediaStream.id === "call-2") {
          accepting = settled(brtc.acceptStream());
        }
      });
      await loseAndRecover();
      const attempt = lastClient();
      expect((brtc as any).signaling.isRebuilding).toBe(true);

      await reoffer([{ streamId: "call-2", trackId: "t-2", mid: "2" }], { "t-2": { from: "+15550002222", autoAccepted: false } });
      expect(available).toHaveBeenCalledTimes(1);

      const [publishing, subscribing] = currentPeers();
      await publishing.setState("connected");
      await jest.advanceTimersByTimeAsync(1_000);
      await subscribing.setState("connected");
      await flush();

      expect(available).toHaveBeenCalledTimes(2);
      expect(available.mock.calls[1][0]).toMatchObject({ from: "+15550002222", autoAccepted: false });
      expect(available.mock.calls[1][0].mediaStream.id).toBe("call-2");
      expect(recovered.mock.invocationCallOrder[0]).toBeLessThan(reconnected.mock.invocationCallOrder[0]);
      expect(reconnected.mock.invocationCallOrder[0]).toBeLessThan(available.mock.invocationCallOrder[1]);
      expect((await accepting!).value).toEqual({});
      expect(methods(attempt).filter((m: string) => m === "acceptStream")).toHaveLength(1);
      expect([available, unavailable, recovered, reconnected].map((m) => m.mock.calls.length)).toEqual([2, 0, 1, 1]);
    });

    test("R-124 R-34 a call offered before the recovery completes that ends before it does is never announced, and gets no streamUnavailable", async () => {
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      mockGateway.peerState = "connecting";
      await loseAndRecover();
      await reoffer([{ streamId: "call-2", trackId: "t-2", mid: "2" }], { "t-2": { from: "+15550002222" } });
      currentPeers()[1].endCall("call-2");

      for (const pc of currentPeers()) {
        await pc.setState("connected");
      }
      await flush();

      expect([available, unavailable, recovered].map((m) => m.mock.calls.length)).toEqual([1, 0, 1]);
    });

    test("R-35 an outbound request in flight at the loss fails and is never sent again", async () => {
      mockGateway.unanswered.add("requestOutboundConnection");
      const outbound = settled(brtc.requestOutboundConnection("+15551234567", EndpointType.PHONE_NUMBER));
      mockGateway.unanswered.clear();

      await loseAndRecover();

      expect((await outbound).error.message).toBe("websocket closed before reply");
      const sent = mockGateway.clients.flatMap((client) => methods(client)).filter((m: string) => m === "requestOutboundConnection");
      expect(sent).toHaveLength(1);
    });

    test("R-36 an outbound request made during the recovery fails at once and is never sent", async () => {
      lastClient().drop(1006);
      const outbound = await settled(brtc.requestOutboundConnection("+15551234567", EndpointType.PHONE_NUMBER));
      lastClient().open();
      await flush();

      expectRecovering(outbound);
      expect(mockGateway.clients.flatMap((client) => methods(client))).not.toContain("requestOutboundConnection");
    });
  });

  describe("the attempt loop, from the application's side", () => {
    test("R-41 attempts that fail before one succeeds: one streamRecovered, not one per attempt", async () => {
      const appStream = appStreamOf();
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      lastClient().drop(1006);
      lastClient().fail("network down");
      await jest.advanceTimersByTimeAsync(P);
      lastClient().fail("network down");
      await jest.advanceTimersByTimeAsync(P);
      lastClient().open();
      await flush();

      expect(recoverParam(lastClient())).toBe("3");
      expect(recovered).toHaveBeenCalledTimes(1);
      expect(recovered.mock.calls[0][0].mediaStream).toBe(appStream);
      expect([available, unavailable].map((m) => m.mock.calls.length)).toEqual([1, 0]);
    });

    test("R-42 a refused recoverSession is a failed attempt: no stream event, and the next attempt recovers the call on the same stream", async () => {
      mockGateway.recoverResult = { recovered: false, reason: "cannotRecover" };
      const appStream = appStreamOf();
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];

      await loseAndRecover();
      expect([available, unavailable, recovered, onError].map((m) => m.mock.calls.length)).toEqual([1, 0, 0, 0]);
      mockGateway.recoverResult = { recovered: true };
      await jest.advanceTimersByTimeAsync(P);
      expect(recoverParam(lastClient())).toBe("2");
      lastClient().open();
      await flush();

      expect(recovered.mock.calls.map(([event]) => event.mediaStream)).toEqual([appStream]);
      expect([available, unavailable, onError].map((m) => m.mock.calls.length)).toEqual([1, 0, 0]);
      expect(mockGateway.clients.flatMap((client) => methods(client)).filter((m: string) => m === "setMediaPreferences")).toHaveLength(1);
    });

    test("R-45 the window ends with every attempt failed: each call stream ends, then one terminal error, and nothing more", async () => {
      const appStream = appStreamOf();
      lastClient().drop(1006);
      await failEveryAttempt();
      const clients = mockGateway.clients.length;
      await jest.advanceTimersByTimeAsync(W);

      expect(clients).toBe(1 + W / P);
      expect(mockGateway.clients).toHaveLength(clients);
      expect(unavailable.mock.calls.map(([event]) => event.mediaStream)).toEqual([appStream]);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0][0]).toMatchObject({ terminal: true, code: BandwidthRtcErrorCode.CONNECTION_LOST });
      expect(unavailable.mock.invocationCallOrder[0]).toBeLessThan(onError.mock.invocationCallOrder[0]);
      expect(onReady).toHaveBeenCalledTimes(1);
    });

    test("R-49 a loss while the recovered peers connect: no stream event for that attempt; the next attempt completes it", async () => {
      const appStream = appStreamOf();
      mockGateway.peerState = "connecting";
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-2", mid: "1" }];
      await loseAndRecover();
      expect(recovered).not.toHaveBeenCalled();

      // The half-built peers fail before both connect
      await currentPeers()[1].setState("failed");
      expect([recovered, unavailable].map((m) => m.mock.calls.length)).toEqual([0, 0]);
      await jest.advanceTimersByTimeAsync(P);
      expect(recoverParam(lastClient())).toBe("2");

      mockGateway.peerState = "connected";
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-3", mid: "1" }];
      lastClient().open();
      await flush();

      expect(recovered).toHaveBeenCalledTimes(1);
      expect(recovered.mock.calls[0][0]).toEqual({ streamId: "call-1", mediaStream: appStream, trackIds: { "track-old": "track-3" } });
      expect(appStream.getTracks().map((t: any) => t.id)).toEqual(["track-3"]);
    });

    test("R-124 R-49 a call new in an attempt that then fails is dropped with that attempt: the next attempt lists only the streams the app holds, and the gateway's new offer of it is announced once, after onReconnected, with that offer's details", async () => {
      const appStream = appStreamOf();
      const reconnected = jest.fn();
      brtc.onReconnected(reconnected);
      mockGateway.peerState = "connecting";
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-2", mid: "1" }];
      await loseAndRecover();
      await reoffer([{ streamId: "call-2", trackId: "t-2", mid: "2" }], { "t-2": { from: "+15550002222", autoAccepted: true } });
      const failedAttemptStream = currentPeers()[1].remoteStreams.find((stream: any) => stream.id === "call-2");
      await currentPeers()[1].setState("failed");
      await jest.advanceTimersByTimeAsync(P);

      mockGateway.peerState = "connected";
      mockGateway.subscribeTracks = [
        { streamId: "call-1", trackId: "track-3", mid: "1" },
        { streamId: "call-2", trackId: "t-3", mid: "2" },
      ];
      mockGateway.answerOfferDetails = { streamMetadata: { "call-2": { from: "+15550002222", fromType: "call", autoAccepted: false } } };
      lastClient().open();
      await flush();

      expect(recoverParam(lastClient())).toBe("2");
      expect(lastClient().calls[0].params.subscribeStreams).toEqual([{ streamId: "call-1", mid: "1" }]);
      expect(recovered.mock.calls.map(([event]) => event.mediaStream)).toEqual([appStream]);
      expect(available).toHaveBeenCalledTimes(2);
      expect(available.mock.calls[1][0]).toMatchObject({ from: "+15550002222", fromType: "call", autoAccepted: false });
      expect(appStreamOf(1).id).toBe("call-2");
      expect(appStreamOf(1)).not.toBe(failedAttemptStream);
      expect(
        appStreamOf(1)
          .getTracks()
          .map((t: any) => t.id),
      ).toEqual(["t-3"]);
      expect(reconnected.mock.invocationCallOrder[0]).toBeLessThan(available.mock.invocationCallOrder[1]);
      expect(unavailable).not.toHaveBeenCalled();
    });

    test("R-124 R-49 a call offered during a rebuild that then fails, not brought back by the next attempt, is never announced and gets no streamUnavailable", async () => {
      mockGateway.peerState = "connecting";
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-2", mid: "1" }];
      await loseAndRecover();
      await reoffer([{ streamId: "call-2", trackId: "t-2", mid: "2" }]);
      await currentPeers()[1].setState("failed");
      await jest.advanceTimersByTimeAsync(P);

      mockGateway.peerState = "connected";
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-3", mid: "1" }];
      lastClient().open();
      await flush();

      expect(lastClient().calls[0].params.subscribeStreams).toEqual([{ streamId: "call-1", mid: "1" }]);
      expect([available, unavailable, recovered].map((m) => m.mock.calls.length)).toEqual([1, 0, 1]);
    });

    test("R-124 R-122 a call offered during a rebuild, then the recovery fails: it is never announced; only the call the app holds ends, then the terminal error", async () => {
      const appStream = appStreamOf();
      mockGateway.peerState = "connecting";
      await loseAndRecover();
      await reoffer([{ streamId: "call-2", trackId: "t-2", mid: "2" }]);
      await currentPeers()[1].setState("failed");
      // The pause after the failed attempt; the next attempt's socket is the one to fail
      await jest.advanceTimersByTimeAsync(P);
      await failEveryAttempt();

      expect(available).toHaveBeenCalledTimes(1);
      expect(unavailable.mock.calls.map(([event]) => event.mediaStream)).toEqual([appStream]);
      expect(onError).toHaveBeenCalledTimes(1);
    });

    test("R-123 R-124 disconnect() while a call offered during the rebuild waits for the recovery to complete: it is never announced", async () => {
      mockGateway.peerState = "connecting";
      await loseAndRecover();
      await reoffer([{ streamId: "call-2", trackId: "t-2", mid: "2" }]);
      brtc.disconnect();
      for (const pc of currentPeers()) {
        await pc.setState("connected");
      }
      await jest.advanceTimersByTimeAsync(W);

      expect([available, unavailable, recovered, onError].map((m) => m.mock.calls.length)).toEqual([1, 0, 0, 0]);
    });

    test("R-50 two separate recoveries: two streamRecovered in total, the same stream throughout", async () => {
      const appStream = appStreamOf();
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-2", mid: "1" }];
      await loseAndRecover();
      await jest.advanceTimersByTimeAsync(60_000);
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-3", mid: "1" }];
      await loseAndRecover();

      expect(recoverParam(lastClient())).toBe("2");
      expect(recovered.mock.calls.map(([event]) => [event.mediaStream, event.trackIds])).toEqual([
        [appStream, { "track-old": "track-2" }],
        [appStream, { "track-2": "track-3" }],
      ]);
      expect([available, unavailable].map((m) => m.mock.calls.length)).toEqual([1, 0]);
    });

    test("R-105 recovered with no surviving streams: each held stream ends after the recovery, no error, no ready, and the session goes on", async () => {
      await connectInTwoCalls();
      await publishLocal("local-1");
      onReady.mockClear();
      mockGateway.subscribeTracks = [];
      let completedWhenEnded = false;
      unavailable.mockImplementation(() => (completedWhenEnded = !(brtc as any).signaling.isRecovering));

      await loseAndRecover();
      const attempt = lastClient();

      expect(unavailable.mock.calls.map(([event]) => event.mediaStream.id)).toEqual(["call-1", "call-2"]);
      expect(completedWhenEnded).toBe(true);
      expect([recovered, onError, onReady].map((m) => m.mock.calls.length)).toEqual([0, 0, 0]);
      expect(attempt.calls[0].params).toMatchObject({
        publishStreamIds: ["local-1"],
        subscribeStreams: [
          { streamId: "call-1", mid: "1" },
          { streamId: "call-2", mid: "2" },
        ],
      });
      expect(methods(attempt).filter((m: string) => m === "offerSdp")).toHaveLength(1);
      expect(methods(attempt)).not.toContain("setMediaPreferences");
      const uniqueIds = mockGateway.clients.map((client) => new URL(client.url).searchParams.get("uniqueId"));
      expect(new Set(uniqueIds).size).toBe(1);

      // The session goes on: a call offered afterwards arrives as usual, and a later loss is recovered
      await reoffer([{ streamId: "call-3", trackId: "c-1", mid: "3" }]);
      expect(available.mock.calls.map(([event]) => event.mediaStream.id)).toEqual(["call-1", "call-2", "call-3"]);
      lastClient().drop(1006);
      expect(recoverParam(lastClient())).toBe("2");
    });

    test("R-43 a gateway that does not know recoverSession: the session is set up again on that connection as the same device, and for the app it is R-105", async () => {
      await connectInTwoCalls();
      await publishLocal("local-1");
      onReady.mockClear();
      mockGateway.recoverError = { code: -32601, message: "method not found" };
      mockGateway.subscribeTracks = [];
      lastClient().drop(1006);
      expectRecovering(await settled(brtc.hangupConnection("call-1", EndpointType.CALL_ID)));
      expectRecovering(await settled(brtc.requestOutboundConnection("+15551234567", EndpointType.PHONE_NUMBER)));
      const attempt = lastClient();
      attempt.open();
      await flush();
      // A gateway from before recovery sends ready for this setup, as for any connect
      attempt.emit("ready", {});
      await flush();

      expect(methods(attempt).slice(0, 2)).toEqual(["recoverSession", "setMediaPreferences"]);
      expect(methods(attempt).filter((m: string) => m === "answerSdp")).toHaveLength(2);
      expect(methods(attempt).filter((m: string) => m === "offerSdp")).toHaveLength(1);
      expect(unavailable.mock.calls.map(([event]) => event.mediaStream.id)).toEqual(["call-1", "call-2"]);
      expect([recovered, onError, onReady].map((m) => m.mock.calls.length)).toEqual([0, 0, 0]);
      expect(methods(attempt).filter((m: string) => ["hangupConnection", "requestOutboundConnection"].includes(m))).toEqual([]);
      expect(mockGateway.clients.map((client) => new URL(client.url).searchParams.get("uniqueId")).every((id, _, ids) => id === ids[0])).toBe(true);

      await jest.advanceTimersByTimeAsync(W);
      expect(lastClient()).toBe(attempt);
      mockGateway.recoverError = undefined;
      attempt.drop(1006);
      expect(recoverParam(lastClient())).toBe("2");
    });

    test("R-82 offline past the window: nothing reaches the app while it lasts, then each call stream ends and one terminal error", async () => {
      lastClient().drop(1006);
      const started = Date.now();
      while (onError.mock.calls.length === 0) {
        expect([unavailable, recovered].map((m) => m.mock.calls.length)).toEqual([0, 0]);
        lastClient().fail("network down");
        await jest.advanceTimersByTimeAsync(P);
      }

      expect(Date.now() - started).toBe(W);
      await jest.advanceTimersByTimeAsync(W);
      expect(unavailable).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0][0]).toMatchObject({ terminal: true, code: BandwidthRtcErrorCode.CONNECTION_LOST });
      expect(currentPeers().every((pc) => pc.closed)).toBe(true);
      expect(unavailable.mock.invocationCallOrder[0]).toBeLessThan(onError.mock.invocationCallOrder[0]);
    });

    test("R-81 offline for less than the window, then online: recovered on the first attempt after", async () => {
      const appStream = appStreamOf();
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      lastClient().drop(1006);
      for (let i = 0; i < 8; i++) {
        lastClient().fail("network down");
        await jest.advanceTimersByTimeAsync(P);
      }
      lastClient().open();
      await flush();

      expect(recoverParam(lastClient())).toBe("9");
      expect(recovered.mock.calls.map(([event]) => event.mediaStream)).toEqual([appStream]);
      expect([available, unavailable, onError].map((m) => m.mock.calls.length)).toEqual([1, 0, 0]);
    });

    test("R-72 a rebuild that fails before the new connection delivers a track keeps the old one open, so the app's stream keeps a live track", async () => {
      const appStream = appStreamOf();
      const [, oldSubscribing] = currentPeers();
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      mockGateway.failSubscribeOffer = true;
      await loseAndRecover();

      expect(oldSubscribing.closed).toBe(false);
      expect(appStream.getTracks().map((t: any) => [t.id, t.readyState])).toEqual([["track-old", "live"]]);

      mockGateway.failSubscribeOffer = false;
      await jest.advanceTimersByTimeAsync(P);
      lastClient().open();
      await flush();

      expect(appStream.getTracks().map((t: any) => [t.id, t.readyState])).toEqual([["track-new", "live"]]);
      expect(oldSubscribing.closed).toBe(true);
      expect(recovered).toHaveBeenCalledTimes(1);
      expect(peerConnections.filter((pc) => !pc.closed)).toEqual(currentPeers());
    });

    test("R-49 a loss while the new subscribing connection is being answered keeps the connection whose track the app's stream holds", async () => {
      const appStream = appStreamOf();
      const [, oldSubscribing] = currentPeers();
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-2", mid: "1" }];
      mockGateway.unanswered.add("answerSdp:subscribe");
      lastClient().drop(1006);
      lastClient().open();
      await flush();
      const [, interrupted] = currentPeers();
      expect(appStream.getTracks().map((t: any) => t.id)).toEqual(["track-2"]);

      lastClient().drop(1006);
      await flush();
      expect(interrupted.closed).toBe(false);
      expect(oldSubscribing.closed).toBe(true);
      expect(appStream.getTracks().map((t: any) => [t.id, t.readyState])).toEqual([["track-2", "live"]]);

      mockGateway.unanswered.clear();
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-3", mid: "1" }];
      await jest.advanceTimersByTimeAsync(P);
      lastClient().open();
      await flush();

      expect(appStream.getTracks().map((t: any) => [t.id, t.readyState])).toEqual([["track-3", "live"]]);
      expect(interrupted.closed).toBe(true);
      expect(peerConnections.filter((pc) => !pc.closed)).toEqual(currentPeers());
      expect(recovered.mock.calls.map(([event]) => event.trackIds)).toEqual([{ "track-old": "track-3" }]);
    });

    test("R-22 a gateway ready on a recovery socket is not passed to the app", async () => {
      await loseAndRecover();
      lastClient().emit("ready", {});
      await flush();

      expect(onReady).toHaveBeenCalledTimes(1);
      expect(recovered).toHaveBeenCalledTimes(1);
    });

    test("R-80 a network change seen as a dropped socket recovers the call like R-22", async () => {
      const appStream = appStreamOf();
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];

      await loseAndRecover();

      expect(new URL(lastClient().url).searchParams.get("uniqueId")).toBe(new URL(mockGateway.clients[0].url).searchParams.get("uniqueId"));
      expect(recovered.mock.calls.map(([event]) => event.mediaStream)).toEqual([appStream]);
      expect([available, unavailable].map((m) => m.mock.calls.length)).toEqual([1, 0]);
    });
  });

  describe("onReconnecting and onReconnected: the session reconnects, a call stream is recovered", () => {
    let reconnecting: jest.Mock;
    let reconnected: jest.Mock;
    const counts = () => [reconnecting, reconnected].map((m) => m.mock.calls.length);
    const firstCall = (mock: jest.Mock, index = 0) => mock.mock.invocationCallOrder[index];

    beforeEach(() => {
      reconnecting = jest.fn();
      reconnected = jest.fn();
      brtc.onReconnecting(reconnecting);
      brtc.onReconnected(reconnected);
    });

    test("R-120 R-121 (a) onReconnecting fires once at the loss, with no arguments; onReconnected once the recovery completes, after onStreamRecovered", async () => {
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      lastClient().drop(1006);
      expect(counts()).toEqual([1, 0]);
      expect(reconnecting.mock.calls[0]).toEqual([]);

      lastClient().open();
      await flush();

      expect(counts()).toEqual([1, 1]);
      expect(reconnected.mock.calls[0]).toEqual([]);
      expect(recovered).toHaveBeenCalledTimes(1);
      expect(firstCall(recovered)).toBeLessThan(firstCall(reconnected));
      await jest.advanceTimersByTimeAsync(W);
      expect(counts()).toEqual([1, 1]);
    });

    test("R-120 R-124 an action made inside onReconnecting fails at once (R-117); one made inside onReconnected is sent", async () => {
      let fromReconnecting: Promise<{ value?: any; error?: any }> | undefined;
      let fromReconnected: Promise<any> | undefined;
      reconnecting.mockImplementation(() => (fromReconnecting = settled(brtc.requestOutboundConnection("+15551234567", EndpointType.PHONE_NUMBER))));
      reconnected.mockImplementation(() => (fromReconnected = brtc.requestOutboundConnection("+15557654321", EndpointType.PHONE_NUMBER)));

      await loseAndRecover();

      expectRecovering(await fromReconnecting!);
      await expect(fromReconnected).resolves.toEqual({ accepted: true });
      expect(methods(lastClient()).filter((m: string) => m === "requestOutboundConnection")).toHaveLength(1);
    });

    test("R-120 an onReconnecting that throws does not stop the recovery", async () => {
      reconnecting.mockImplementation(() => {
        throw new Error("application bug");
      });
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];

      await loseAndRecover();

      expect(recoverParam(lastClient())).toBe("1");
      expect(recovered).toHaveBeenCalledTimes(1);
      expect(counts()).toEqual([1, 1]);
    });

    test("R-120 attempts that fail before one succeeds (R-41): one onReconnecting and one onReconnected, not one per attempt", async () => {
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      lastClient().drop(1006);
      lastClient().fail("network down");
      await jest.advanceTimersByTimeAsync(P);
      lastClient().fail("network down");
      await jest.advanceTimersByTimeAsync(P);
      expect(counts()).toEqual([1, 0]);
      lastClient().open();
      await flush();

      expect(recoverParam(lastClient())).toBe("3");
      expect(counts()).toEqual([1, 1]);
    });

    test("R-125 (a) a loss while the recovered peers connect (R-49) is an attempt of the same recovery: no second onReconnecting, and onReconnected only at completion", async () => {
      mockGateway.peerState = "connecting";
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-2", mid: "1" }];
      await loseAndRecover();
      await currentPeers()[1].setState("failed");
      await jest.advanceTimersByTimeAsync(P);
      expect(counts()).toEqual([1, 0]);

      mockGateway.peerState = "connected";
      lastClient().open();
      await flush();

      expect(counts()).toEqual([1, 1]);
    });

    test("R-125 (b) two separate recoveries (R-50): each fires onReconnecting then onReconnected, alternating", async () => {
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-2", mid: "1" }];
      await loseAndRecover();
      await jest.advanceTimersByTimeAsync(60_000);
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-3", mid: "1" }];
      await loseAndRecover();

      expect(counts()).toEqual([2, 2]);
      const order = [firstCall(reconnecting), firstCall(reconnected), firstCall(reconnecting, 1), firstCall(reconnected, 1)];
      expect([...order].sort((a, b) => a - b)).toEqual(order);
    });

    test("R-121 (b) no call stream survived (R-105): onReconnected still fires once, after each held stream's streamUnavailable", async () => {
      await connectInTwoCalls();
      mockGateway.subscribeTracks = [];

      await loseAndRecover();

      expect(counts()).toEqual([1, 1]);
      expect(unavailable).toHaveBeenCalledTimes(2);
      expect(firstCall(unavailable, 1)).toBeLessThan(firstCall(reconnected));
    });

    test("R-121 (c) after the setup on a gateway that does not know recoverSession (R-43): onReconnected fires once, after each held stream's streamUnavailable", async () => {
      await connectInTwoCalls();
      mockGateway.recoverError = { code: -32601, message: "method not found" };
      mockGateway.subscribeTracks = [];

      await loseAndRecover();

      expect(methods(lastClient()).slice(0, 2)).toEqual(["recoverSession", "setMediaPreferences"]);
      expect(counts()).toEqual([1, 1]);
      expect(unavailable).toHaveBeenCalledTimes(2);
      expect(firstCall(unavailable, 1)).toBeLessThan(firstCall(reconnected));
    });

    test("R-122 a recovery that fails (R-45): no onReconnected, only the streamUnavailable batch and the terminal error", async () => {
      lastClient().drop(1006);
      await failEveryAttempt();
      await jest.advanceTimersByTimeAsync(W);

      expect(counts()).toEqual([1, 0]);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(firstCall(reconnecting)).toBeLessThan(firstCall(unavailable));
    });

    test("R-123 (b) disconnect() during a recovery that then succeeds in the background (R-66): no onReconnected", async () => {
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      lastClient().drop(1006);
      brtc.disconnect();
      const attempt = lastClient();
      attempt.open();
      await flush();
      await jest.advanceTimersByTimeAsync(W);

      expect(attempt.notifications.filter((m: string) => m !== "deviceDiagnostics")).toEqual(["leave"]);
      expect(counts()).toEqual([1, 0]);
    });

    test("R-123 (c) disconnect() from inside onReconnecting: the leave goes out on the attempt, and nothing more reaches the app", async () => {
      reconnecting.mockImplementation(() => brtc.disconnect());
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      lastClient().drop(1006);
      const attempt = lastClient();
      attempt.open();
      await flush();
      await jest.advanceTimersByTimeAsync(W);

      expect(attempt.notifications.filter((m: string) => m !== "deviceDiagnostics")).toEqual(["leave"]);
      expect(counts()).toEqual([1, 0]);
      expect([available, unavailable, recovered, onError].map((m) => m.mock.calls.length)).toEqual([1, 0, 0, 0]);
    });

    test("R-123 (d) disconnect() after the session is recovered but before its new peers connect: no onReconnected", async () => {
      mockGateway.peerState = "connecting";
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      await loseAndRecover();
      brtc.disconnect();
      for (const pc of currentPeers()) {
        await pc.setState("connected");
      }
      await flush();

      expect(counts()).toEqual([1, 0]);
    });

    test("R-123 (d) disconnect() from inside a recovery's onStreamRecovered (R-78): no onReconnected", async () => {
      recovered.mockImplementation(() => brtc.disconnect());
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];

      await loseAndRecover();

      expect(recovered).toHaveBeenCalledTimes(1);
      expect(counts()).toEqual([1, 0]);
    });

    test("R-120 R-121 neither callback on a first connect(), on a gateway that never sends a heartbeat (R-10), or on disconnect() while connected (R-13, R-123 (a))", async () => {
      brtc.disconnect();
      await connect();
      await jest.advanceTimersByTimeAsync(W * 2);
      brtc.disconnect();
      await jest.advanceTimersByTimeAsync(W);

      expect(counts()).toEqual([0, 0]);
    });

    test.each([
      ["R-05", 4401],
      ["R-06", 4409],
    ])("R-120 %s a reserved close (%d) while connected starts no recovery: neither callback, only the terminal error", async (_id, code) => {
      lastClient().drop(code);
      await jest.advanceTimersByTimeAsync(W);

      expect(counts()).toEqual([0, 0]);
      expect(onError).toHaveBeenCalledTimes(1);
    });

    test("R-121 (d) idle, nothing held (R-20): onReconnected once, and the app's ready is not called again", async () => {
      brtc.disconnect();
      mockGateway.subscribeTracks = [];
      await connect();
      onReady.mockClear();

      await loseAndRecover();

      expect(counts()).toEqual([1, 1]);
      expect(onReady).not.toHaveBeenCalled();
    });

    test("R-121 (e) the rebuild's publish offerSdp fails (R-28): onReconnected once, and the publish error as R-28", async () => {
      await publishLocal("local-1");
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      mockGateway.failOfferSdp = true;

      await loseAndRecover();
      await jest.advanceTimersByTimeAsync(W * 2);

      expect(counts()).toEqual([1, 1]);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0][0]).toMatchObject({ terminal: false, code: BandwidthRtcErrorCode.REPUBLISH_FAILED });
    });

    test("R-125 (a) a loss before the recoverSession reply (R-48) is an attempt of the same recovery: no second onReconnecting", async () => {
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      mockGateway.unanswered.add("recoverSession");
      lastClient().drop(1006);
      const first = lastClient();
      first.open();
      await flush();
      first.drop(1006);
      mockGateway.unanswered.clear();
      await jest.advanceTimersByTimeAsync(P);
      expect(counts()).toEqual([1, 0]);

      lastClient().open();
      await flush();

      expect(recoverParam(lastClient())).toBe("2");
      expect(counts()).toEqual([1, 1]);
    });

    test("R-123 (d) disconnect() while the rebuild's republish offerSdp is unanswered (R-77): no onReconnected", async () => {
      await publishLocal("local-1");
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      mockGateway.unanswered.add("offerSdp");
      await loseAndRecover();
      brtc.disconnect();
      mockGateway.unanswered.clear();
      await jest.advanceTimersByTimeAsync(W);

      expect(counts()).toEqual([1, 0]);
    });

    test("R-123 (e) connect() after disconnect() during a recovery (R-114): the new session's first connect fires neither; a later loss of it fires onReconnecting once", async () => {
      lastClient().drop(1006);
      brtc.disconnect();
      mockGateway.subscribeTracks = [];
      await connect();
      await jest.advanceTimersByTimeAsync(W);
      expect(counts()).toEqual([1, 0]);

      await loseAndRecover();

      expect(counts()).toEqual([2, 1]);
    });

    test("R-132 a throwing onStreamUnavailable in the completion batch does not skip the rest of the batch or onReconnected", async () => {
      await connectInTwoCalls();
      unavailable.mockImplementation(() => {
        throw new Error("application bug");
      });
      mockGateway.subscribeTracks = [];

      await loseAndRecover();

      expect(unavailable.mock.calls.map(([event]) => event.mediaStream.id)).toEqual(["call-1", "call-2"]);
      expect(counts()).toEqual([1, 1]);
    });

    test("R-132 a throwing onStreamRecovered in the completion batch does not skip the rest of the batch, onReconnected or the held announcement", async () => {
      await connectInTwoCalls();
      recovered.mockImplementation(() => {
        throw new Error("application bug");
      });
      mockGateway.subscribeTracks = [
        { streamId: "call-1", trackId: "a-2", mid: "1" },
        { streamId: "call-2", trackId: "b-2", mid: "2" },
        { streamId: "call-9", trackId: "t-9", mid: "3" },
      ];

      await loseAndRecover();

      expect(recovered.mock.calls.map(([event]) => event.streamId)).toEqual(["call-1", "call-2"]);
      expect(counts()).toEqual([1, 1]);
      expect(available.mock.calls.map(([event]) => event.mediaStream.id)).toEqual(["call-1", "call-2", "call-9"]);
    });

    test("R-132 R-122 a throwing onStreamUnavailable in a failed recovery's end does not skip the other streams or the terminal error", async () => {
      await connectInTwoCalls();
      unavailable.mockImplementation(() => {
        throw new Error("application bug");
      });
      lastClient().drop(1006);
      // Bounded, so a terminal error that never comes cannot loop forever: every attempt fails until the window ends
      for (let i = 0; i <= W / P + 2 && onError.mock.calls.length === 0; i++) {
        lastClient().fail("network down");
        await jest.advanceTimersByTimeAsync(P);
      }

      expect(unavailable.mock.calls.map(([event]) => event.mediaStream.id)).toEqual(["call-1", "call-2"]);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0][0]).toMatchObject({ terminal: true, code: BandwidthRtcErrorCode.CONNECTION_LOST });
      expect(counts()).toEqual([1, 0]);
    });

    test("R-132 a throwing onStreamAvailable for a held call does not keep back the next held call", async () => {
      available.mockImplementation((event: any) => {
        if (event.mediaStream.id === "call-8") {
          throw new Error("application bug");
        }
      });
      mockGateway.subscribeTracks = [
        { streamId: "call-1", trackId: "track-new", mid: "1" },
        { streamId: "call-8", trackId: "t-8", mid: "2" },
        { streamId: "call-9", trackId: "t-9", mid: "3" },
      ];

      await loseAndRecover();

      expect(available.mock.calls.map(([event]) => event.mediaStream.id)).toEqual(["call-1", "call-8", "call-9"]);
      expect(counts()).toEqual([1, 1]);
    });

    test("R-120 ICE disconnected that returns to connected by itself (R-12) fires neither callback", async () => {
      const [, subscribing] = currentPeers();
      await subscribing.setState("disconnected");
      await subscribing.setState("connected");
      await jest.advanceTimersByTimeAsync(W);

      expect(counts()).toEqual([0, 0]);
    });
  });

  // Every application callback is called through the SDK's guard: one that throws is logged at error level,
  // its error does not escape into the browser's event or timer that called it, and the SDK finishes its work
  describe("an application callback that throws, outside a recovery (R-132)", () => {
    const ids = (mock: jest.Mock) => mock.mock.calls.map(([event]) => event.mediaStream.id);
    const threw = (name: string) => expect(logger.error).toHaveBeenCalledWith(`The application's ${name} callback threw`, expect.any(Error));

    test("R-132 (f) a throwing onStreamAvailable for a new call is logged; the offer is still answered and its other new call announced", async () => {
      available.mockImplementation((event: any) => {
        if (event.mediaStream.id === "call-2") {
          throw new Error("application bug");
        }
      });
      const answers = () => methods(lastClient()).filter((m: string) => m === "answerSdp").length;
      const answered = answers();

      await reoffer([
        { streamId: "call-2", trackId: "t-2", mid: "2" },
        { streamId: "call-3", trackId: "t-3", mid: "3" },
      ]);

      expect(available.mock.calls.map(([event]) => event.mediaStream.id)).toEqual(["call-1", "call-2", "call-3"]);
      expect(answers()).toBe(answered + 1);
      threw("onStreamAvailable");
    });

    test("R-132 (f) a throwing onStreamUnavailable when a call ends is logged, and does not escape into the browser's removetrack event", async () => {
      unavailable.mockImplementation(() => {
        throw new Error("application bug");
      });
      const [, subscribing] = currentPeers();

      expect(() => subscribing.endCall("call-1")).not.toThrow();

      expect(unavailable.mock.calls.map(([event]) => event.mediaStream.id)).toEqual(["call-1"]);
      threw("onStreamUnavailable");
    });

    test("R-132 (f) a throwing onStreamRecovered after a re-offer is logged; the other stream still gets its callback, and the offer's revision is recorded", async () => {
      await connectInTwoCalls();
      recovered.mockImplementation(() => {
        throw new Error("application bug");
      });

      await reoffer([
        { streamId: "call-1", trackId: "a-2", mid: "1" },
        { streamId: "call-2", trackId: "b-2", mid: "2" },
      ]);
      const recoveredStreams = recovered.mock.calls.map(([event]) => event.streamId);

      // The same revision again is dropped, so it was recorded although a callback threw
      mockGateway.reofferTracks = [{ streamId: "call-3", trackId: "c-1", mid: "3" }];
      lastClient().emit("sdpOffer", { sdpOffer: "v=0 subscribe-reoffer", sdpRevision: revision });
      await flush();

      // Both outcomes in one assertion, so a failure shows each of them
      expect({ recoveredStreams, announcedStreams: available.mock.calls.map(([event]) => event.mediaStream.id) }).toEqual({
        recoveredStreams: ["call-1", "call-2"],
        announcedStreams: ["call-1", "call-2"],
      });
      threw("onStreamRecovered");
    });

    test("R-132 (h) a throwing onError at the session's terminal end is logged, raises no second error, and the end is torn down", async () => {
      onError.mockImplementation(() => {
        throw new Error("application bug");
      });

      expect(() => lastClient().drop(4409)).not.toThrow();
      await flush();

      expect(onError).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith("onError handler threw", expect.any(Error));
      expect(ids(unavailable)).toEqual(["call-1"]);
      expect((brtc as any).signaling.isRecovering).toBe(false);
      // The session is over: a new connect() sets a new one up
      await connect();
      expect(onError).toHaveBeenCalledTimes(1);
    });

    test("R-132 (g) a throwing onReady is logged, and connect() still resolves", async () => {
      brtc.disconnect();
      onReady.mockClear();
      onReady.mockImplementation(() => {
        throw new Error("application bug");
      });

      await connect();

      expect(onReady).toHaveBeenCalledTimes(1);
      threw("onReady");
    });

    test("R-132 (i) a throwing onDtmfSent is logged, and does not escape into the browser's tonechange event", async () => {
      const dtmfSent = jest.fn(() => {
        throw new Error("application bug");
      });
      brtc.onDtmfSent(dtmfSent);
      await publishLocal("local-1");
      const [publishing] = currentPeers();
      const [eventName, onToneChange] = publishing.transceivers[0].sender.dtmf.addEventListener.mock.calls[0];
      expect(eventName).toBe("tonechange");

      expect(() => onToneChange({ tone: "5" })).not.toThrow();

      expect(dtmfSent).toHaveBeenCalledWith({ tone: "5", streamId: "local-1" });
      threw("onDtmfSent");
    });

    test("R-132 (i) a throwing audio level handler is logged, and does not escape into the level detector", async () => {
      // An AudioContext the detector can be built and stopped with; no sample is taken, as no time passes
      class TestAudioContext extends MockAudioContext {
        close() {
          return Promise.resolve();
        }
      }
      const realAudioContext = (global as any).AudioContext;
      (global as any).AudioContext = TestAudioContext;
      try {
        const onLevel = jest.fn(() => {
          throw new Error("application bug");
        });
        const local = new FakeMediaStream("local-1", [localTrack("mic-local-1")]);
        await brtc.publish(local as any, onLevel);
        const detector = (brtc as any).publishedStreams.get("local-1").audioLevelDetector;

        expect(() => detector.emit("audioLevelChange", AudioLevel.HIGH)).not.toThrow();

        expect(onLevel).toHaveBeenCalledWith(AudioLevel.HIGH);
        threw("audioLevelChangeHandler");
        brtc.disconnect();
      } finally {
        (global as any).AudioContext = realAudioContext;
      }
    });
  });

  // connect() settles once, with the same object onError gets, whatever ends the session before it resolves
  describe("R-139 the four error codes, and a failed connect() by moment: connect() and onError get one error object", () => {
    // Starts a new session's connect() and records how it settles, without awaiting it
    async function connectPending() {
      brtc.disconnect();
      onError.mockClear();
      let outcome: { value?: any; error?: any } | undefined;
      settled(brtc.connect({ endpointToken: "t" })).then((result) => (outcome = result));
      await flush();
      return () => outcome;
    }

    // connect() fails before the setup is answered, by moment; every one of them is CONNECT_FAILED
    async function failBeforeSetupAnswer(moment: string) {
      if (moment === "refused upgrade") {
        lastClient().fail("Unexpected server response: 403");
      } else if (moment === "setup answered with an error") {
        mockGateway.failSetup = true;
        lastClient().open();
      } else if (moment === "closed before the setup answer") {
        lastClient().drop(1011);
      } else {
        lastClient().fail("network down");
        await jest.advanceTimersByTimeAsync(W);
      }
      await flush();
    }

    test.each(["refused upgrade", "setup answered with an error", "closed before the setup answer", "retries run out"])(
      "R-139 (a) CONNECT_FAILED, terminal: connect() fails before the setup is answered (%s); connect() and onError get one error, and nothing else is reported",
      async (moment) => {
        onReady.mockClear();
        available.mockClear();
        const reconnecting = jest.fn();
        brtc.onReconnecting(reconnecting);
        const outcome = await connectPending();

        await failBeforeSetupAnswer(moment);

        expect(onError).toHaveBeenCalledTimes(1);
        expect(outcome()?.error).toBe(onError.mock.calls[0][0]);
        expect(outcome()?.error).toMatchObject({ code: BandwidthRtcErrorCode.CONNECT_FAILED, terminal: true });
        expect([onReady.mock.calls.length, available.mock.calls.length, reconnecting.mock.calls.length]).toEqual([0, 0, 0]);
        expect(mockGateway.clients.filter((client) => recoverParam(client) !== null)).toHaveLength(0);
      },
    );

    test("R-139 (b) CONNECTION_LOST, terminal: a loss not recovered within the window: onError once, after onStreamUnavailable", async () => {
      lastClient().drop(1006);
      await failEveryAttempt();

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0][0]).toMatchObject({ code: BandwidthRtcErrorCode.CONNECTION_LOST, terminal: true });
      expect(unavailable.mock.invocationCallOrder[0]).toBeLessThan(onError.mock.invocationCallOrder[0]);
    });

    test("R-139 (c) CONNECTION_CLOSED, terminal: a reserved close on an established session: onError once, after onStreamUnavailable", async () => {
      lastClient().drop(4409);
      await flush();

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0][0]).toMatchObject({ code: BandwidthRtcErrorCode.CONNECTION_CLOSED, terminal: true });
      expect(unavailable.mock.invocationCallOrder[0]).toBeLessThan(onError.mock.invocationCallOrder[0]);
    });

    test("R-139 (d) REPUBLISH_FAILED, not terminal: a published stream not offered again after a recovery: onError once, after onReconnected, and the session stays up", async () => {
      const reconnected = jest.fn();
      brtc.onReconnected(reconnected);
      await publishLocal("local-1");
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      mockGateway.failOfferSdp = true;

      await loseAndRecover();
      await jest.advanceTimersByTimeAsync(W * 2);

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0][0]).toMatchObject({ code: BandwidthRtcErrorCode.REPUBLISH_FAILED, terminal: false });
      expect(reconnected).toHaveBeenCalledTimes(1);
      expect(reconnected.mock.invocationCallOrder[0]).toBeLessThan(onError.mock.invocationCallOrder[0]);
      expect((brtc as any).signaling.isRecovering).toBe(false);
    });

    test("R-139 (d) a re-publish that failed in a recovery that then ends for good: the held error is dropped, and only the terminal error is reported", async () => {
      await publishLocal("local-1");
      // The new peers do not connect: the rebuild's re-publish gives up waiting for its publishing connection
      mockGateway.peerState = "connecting";
      await loseAndRecover();
      await jest.advanceTimersByTimeAsync(11_000);
      expect(onError).not.toHaveBeenCalled();

      lastClient().drop(1006);
      // The rebuild failed: the next attempt starts after the pause between attempts
      await jest.advanceTimersByTimeAsync(P);
      await failEveryAttempt();

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0][0]).toMatchObject({ code: BandwidthRtcErrorCode.CONNECTION_LOST, terminal: true });
    });

    test("R-139 (f) the setup request is answered with an error: connect() rejects with one CONNECT_FAILED terminal error, the same object onError gets", async () => {
      const outcome = await connectPending();

      await failBeforeSetupAnswer("setup answered with an error");

      expect(onError).toHaveBeenCalledTimes(1);
      expect(outcome()?.error).toBe(onError.mock.calls[0][0]);
      expect(outcome()?.error).toMatchObject({ code: BandwidthRtcErrorCode.CONNECT_FAILED, terminal: true });
    });

    test.each([1011, 4000, 4401, 4409])(
      "R-139 (g) the connection closes before the setup is answered with %d, a code the SDK does not retry: connect() rejects with one CONNECT_FAILED terminal error, the same object onError gets",
      async (code) => {
        const outcome = await connectPending();

        lastClient().drop(code);
        await flush();

        expect(onError).toHaveBeenCalledTimes(1);
        expect(outcome()?.error).toBe(onError.mock.calls[0][0]);
        expect(outcome()?.error).toMatchObject({ code: BandwidthRtcErrorCode.CONNECT_FAILED, terminal: true });
      },
    );

    test("R-139 (h) the setup retries run out (R-14 (a)): connect() rejects with one CONNECT_FAILED terminal error, the same object onError gets", async () => {
      const outcome = await connectPending();

      await failBeforeSetupAnswer("retries run out");

      expect(onError).toHaveBeenCalledTimes(1);
      expect(outcome()?.error).toBe(onError.mock.calls[0][0]);
      expect(outcome()?.error).toMatchObject({ code: BandwidthRtcErrorCode.CONNECT_FAILED, terminal: true });
      expect(outcome()?.error.message).toMatch(/^Could not connect within/);
    });

    test("R-139 (i) R-71 lost after the setup answer and before ready, and the recovery fails: connect() rejects with the CONNECTION_LOST terminal error onError gets", async () => {
      const outcome = await connectPending();
      lastClient().open();
      await flush();

      lastClient().drop(1006);
      await failEveryAttempt();

      expect(onError).toHaveBeenCalledTimes(1);
      expect(outcome()?.error).toBe(onError.mock.calls[0][0]);
      expect(outcome()?.error).toMatchObject({ code: BandwidthRtcErrorCode.CONNECTION_LOST, terminal: true });
    });

    test.each([4401, 4409])(
      "R-139 (j) R-71 a reserved close (%d) after the setup is answered and before the first ready: connect() rejects with the terminal error onError gets",
      async (code) => {
        const outcome = await connectPending();
        lastClient().open();
        await flush();

        lastClient().drop(code);
        await flush();

        expect(onError).toHaveBeenCalledTimes(1);
        expect(outcome()?.error).toBe(onError.mock.calls[0][0]);
        expect(outcome()?.error).toMatchObject({ code: BandwidthRtcErrorCode.CONNECTION_CLOSED, terminal: true });
      },
    );

    test("R-139 (k) the setup is answered but its first offer cannot be applied (no loss, no close): connect() rejects with one CONNECT_FAILED terminal error, the same object onError gets; the session is ended with a leave, nothing is retried, and nothing reaches onReady", async () => {
      mockGateway.failSubscribeOffer = true;
      const outcome = await connectPending();
      onReady.mockClear();
      const client = lastClient();
      const clients = mockGateway.clients.length;

      client.open();
      await flush();

      expect(onError).toHaveBeenCalledTimes(1);
      const error = outcome()?.error;
      expect(error).toBe(onError.mock.calls[0][0]);
      expect(error).toMatchObject({ code: BandwidthRtcErrorCode.CONNECT_FAILED, terminal: true });
      expect(error.message).toContain("Failed to set remote offer sdp");
      expect(client.notifications).toContain("leave");
      expect(mockGateway.clients).toHaveLength(clients);

      // A ready the gateway sends after that changes nothing
      client.emit("ready", {});
      await flush();
      expect(onReady).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(1);
    });

    test.each(["refused upgrade", "closed before the setup answer", "setup offers not applicable"])(
      "R-139 (a) a connect() made from inside onError after a failed connect (%s) sets the new session up and resolves",
      async (moment) => {
        let second: { value?: any; error?: any } | undefined;
        onError.mockImplementationOnce(() => {
          // A terminal error: the app starts again, as the README says, from inside the callback
          mockGateway.failSubscribeOffer = false;
          settled(brtc.connect({ endpointToken: "t2" })).then((result) => (second = result));
        });
        if (moment === "setup offers not applicable") {
          mockGateway.failSubscribeOffer = true;
        }
        const outcome = await connectPending();
        const failed = lastClient();

        if (moment === "refused upgrade") {
          failed.fail("Unexpected server response: 403");
        } else if (moment === "closed before the setup answer") {
          failed.drop(1011);
        } else {
          failed.open();
        }
        await flush();
        expect(outcome()?.error).toMatchObject({ code: BandwidthRtcErrorCode.CONNECT_FAILED, terminal: true });

        const fresh = lastClient();
        expect(fresh).not.toBe(failed);
        fresh.open();
        await flush();
        fresh.emit("ready", {});
        await flush();

        expect(second).toEqual({ value: undefined });
        expect(methods(fresh)).toContain("setMediaPreferences");
        expect(onError).toHaveBeenCalledTimes(1);
      },
    );

    test.each([
      ["R-51", "Unexpected server response: 403", "Invalid token"],
      ["R-52", "Unexpected server response: 409", "Endpoint already has an active connection"],
    ])("R-139 (e) %s a refused upgrade (%s): connect() rejects with the one coded error onError gets, its text unchanged", async (_id, response, message) => {
      const outcome = await connectPending();

      lastClient().fail(response);
      await flush();

      expect(onError).toHaveBeenCalledTimes(1);
      const error = outcome()?.error;
      expect(error).toBe(onError.mock.calls[0][0]);
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ message, code: BandwidthRtcErrorCode.CONNECT_FAILED, terminal: true });
    });
  });

  // The endpoint is in call 1 (stream call-1, announced) when a second call takes it over. The app tells the
  // calls apart by stream id. Every offer is applied and answered; accept and decline name no stream, and a
  // hang-up sends the id the app passes.
  describe("R-137 a second call takes over the endpoint", () => {
    let reconnecting: jest.Mock;
    const ids = (mock: jest.Mock) => mock.mock.calls.map(([event]) => event.mediaStream.id);
    const answers = () => methods(lastClient()).filter((m: string) => m === "answerSdp").length;
    const callTwo = { "t-2": { from: "+15550002222", fromType: "call", autoAccepted: true } };
    const promptTwo = { "t-2": { from: "+15550002222", fromType: "call", autoAccepted: false } };

    // A gateway re-offer that takes the given call streams away and adds the given ones
    async function offer(removes: string[], tracks: FakeTrackSpec[], trackMetadata?: object) {
      mockGateway.reofferRemoves = removes;
      await reoffer(tracks, trackMetadata);
      mockGateway.reofferRemoves = [];
    }

    // Connected with autoAccept false, in call 1, and call 2 offered as a prompt
    async function promptedForCallTwo() {
      brtc.disconnect();
      available.mockClear();
      await connect({ autoAccept: false });
      await offer([], [{ streamId: "call-2", trackId: "t-2", mid: "2" }], promptTwo);
    }

    // The app's callbacks, in the order they came
    function events() {
      const all = [
        ...available.mock.calls.map(([event], i) => ({ order: available.mock.invocationCallOrder[i], event: `available ${event.mediaStream.id}` })),
        ...unavailable.mock.calls.map(([event], i) => ({ order: unavailable.mock.invocationCallOrder[i], event: `unavailable ${event.mediaStream.id}` })),
      ];
      return all.sort((a, b) => a.order - b.order).map(({ event }) => event);
    }

    beforeEach(() => {
      reconnecting = jest.fn();
      brtc.onReconnecting(reconnecting);
    });

    test("R-137 (a) autoAccept true: an offer takes call 1 away, then an offer adds call 2: onStreamUnavailable (call 1), then onStreamAvailable (call 2, with its details), each once", async () => {
      const answered = answers();

      await offer(["call-1"], []);
      await offer([], [{ streamId: "call-2", trackId: "t-2", mid: "2" }], callTwo);

      expect(events()).toEqual(["available call-1", "unavailable call-1", "available call-2"]);
      expect(available.mock.calls[1][0]).toMatchObject({ from: "+15550002222", fromType: "call", autoAccepted: true });
      expect(answers()).toBe(answered + 2);
      expect(onError).not.toHaveBeenCalled();
      expect(reconnecting).not.toHaveBeenCalled();
    });

    test("R-137 (b) autoAccept false: call 2 is offered as a prompt and call 1 is untouched: onStreamAvailable (call 2, not auto-accepted) once, nothing for call 1", async () => {
      await promptedForCallTwo();

      expect(events()).toEqual(["available call-1", "available call-2"]);
      expect(available.mock.calls[1][0]).toMatchObject({ from: "+15550002222", autoAccepted: false });
      expect(unavailable).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    });

    test("R-137 (b1) the app accepts: the accept names no stream; onStreamUnavailable (call 1) once when the switch has happened, and no second onStreamAvailable for call 2", async () => {
      await promptedForCallTwo();

      await brtc.acceptStream();
      expect(
        lastClient()
          .calls.filter((call: any) => call.method === "acceptStream")
          .map((call: any) => call.params),
      ).toEqual([{}]);
      await offer(["call-1"], []);

      expect(events()).toEqual(["available call-1", "available call-2", "unavailable call-1"]);
    });

    test("R-137 (b2) the app declines: the decline names no stream; call 1 goes on with nothing for it, and call 2 ends as a declined call ends", async () => {
      await promptedForCallTwo();

      await brtc.declineStream();
      expect(
        lastClient()
          .calls.filter((call: any) => call.method === "declineStream")
          .map((call: any) => call.params),
      ).toEqual([{}]);
      await offer(["call-2"], []);

      expect(events()).toEqual(["available call-1", "available call-2", "unavailable call-2"]);
    });

    test("R-137 (b3) hangupConnection() with call 2's id: the id is sent as given, and it goes as (b2)", async () => {
      await promptedForCallTwo();

      await brtc.hangupConnection("call-id-2", EndpointType.CALL_ID);
      expect(
        lastClient()
          .calls.filter((call: any) => call.method === "hangupConnection")
          .map((call: any) => call.params),
      ).toEqual([{ endpoint: "call-id-2", type: EndpointType.CALL_ID }]);
      await offer(["call-2"], []);

      expect(events()).toEqual(["available call-1", "available call-2", "unavailable call-2"]);
    });

    test("R-137 (b4) hangupConnection() with call 1's id: onStreamUnavailable (call 1) once; the prompt for call 2 stays and can still be accepted", async () => {
      await promptedForCallTwo();

      await brtc.hangupConnection("call-id-1", EndpointType.CALL_ID);
      await offer(["call-1"], []);
      expect(events()).toEqual(["available call-1", "available call-2", "unavailable call-1"]);

      await brtc.acceptStream();

      expect(methods(lastClient())).toContain("acceptStream");
      expect(events()).toEqual(["available call-1", "available call-2", "unavailable call-1"]);
    });

    test.each([
      ["no id", ""],
      ["an id matching neither call", "call-id-9"],
    ])("R-137 (b5) hangupConnection() with %s: the id is sent as given, and it goes as (b2)", async (_case, id) => {
      await promptedForCallTwo();

      await brtc.hangupConnection(id, EndpointType.CALL_ID);
      expect(
        lastClient()
          .calls.filter((call: any) => call.method === "hangupConnection")
          .map((call: any) => call.params),
      ).toEqual([{ endpoint: id, type: EndpointType.CALL_ID }]);
      await offer(["call-2"], []);

      expect(events()).toEqual(["available call-1", "available call-2", "unavailable call-2"]);
    });

    test("R-137 (c) both changes in ONE offer: onStreamUnavailable (call 1) and onStreamAvailable (call 2) each come once (their order is not guaranteed)", async () => {
      const answered = answers();

      await offer(["call-1"], [{ streamId: "call-2", trackId: "t-2", mid: "2" }], callTwo);

      expect(ids(unavailable)).toEqual(["call-1"]);
      expect(ids(available)).toEqual(["call-1", "call-2"]);
      expect(answers()).toBe(answered + 1);
      expect(onError).not.toHaveBeenCalled();
      expect(reconnecting).not.toHaveBeenCalled();
    });
  });

  describe("R-140 connect() called while connected", () => {
    test("R-140 the live session's socket is closed without a leave; a new session is set up on a fresh connect (no recovery parameter, the same device id); the old call streams are dropped with no callback and nothing reaches onError", async () => {
      const old = lastClient();
      const clientsBefore = mockGateway.clients.length;
      mockGateway.subscribeTracks = [];

      await connect();

      expect(mockGateway.clients).toHaveLength(clientsBefore + 1);
      expect(old.notifications).not.toContain("leave");
      expect(old.ready).toBe(false);
      const fresh = lastClient();
      expect(recoverParam(fresh)).toBeNull();
      expect(new URL(fresh.url).searchParams.get("uniqueId")).toBe(new URL(old.url).searchParams.get("uniqueId"));
      expect(methods(fresh)[0]).toBe("setMediaPreferences");
      expect(unavailable).not.toHaveBeenCalled();
      expect(recovered).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();

      // The old session's call is not presented by a later recovery of the new session
      await loseAndRecover();
      const recover = lastClient().calls.find((call: any) => call.method === "recoverSession");
      expect(recover.params.subscribeStreams).toEqual([]);
      expect(unavailable).not.toHaveBeenCalled();
    });
  });

  describe("app actions during a recovery", () => {
    test("R-60 R-61 R-63 every action made during a recovery fails at once with the recovering error and is never sent: hang-up, accept, decline, outbound request, publish; DTMF plays nothing", async () => {
      await publishLocal("local-1");
      const oldSender = currentPeers()[0].transceivers[0].sender.dtmf;
      lastClient().drop(1006);
      const attempt = lastClient();

      const outcomes = await Promise.all([
        settled(brtc.hangupConnection("call-1", EndpointType.CALL_ID)),
        settled(brtc.acceptStream()),
        settled(brtc.declineStream()),
        settled(brtc.requestOutboundConnection("+15551234567", EndpointType.PHONE_NUMBER)),
        settled(publishLocal("local-2")),
        settled(brtc.publish({ audio: true })),
      ]);
      expect(brtc.sendDtmf("5")).toBeUndefined();
      outcomes.forEach(expectRecovering);
      // A publish that would capture: no capture is started
      expect(getUserMedia).not.toHaveBeenCalled();

      attempt.open();
      await flush();
      expect(recovered).toHaveBeenCalledTimes(1);
      const sent = mockGateway.clients.flatMap((client) => methods(client));
      expect(sent.filter((m: string) => ["hangupConnection", "acceptStream", "declineStream", "requestOutboundConnection"].includes(m))).toEqual([]);
      // Only local-1 was re-published; local-2 was never added
      expect(currentPeers()[0].transceivers.map((t: any) => t.streams[0].id)).toEqual(["local-1"]);
      const dtmf = peerConnections.flatMap((pc) => pc.transceivers.map((t: any) => t.sender.dtmf.insertDTMF));
      expect(dtmf.every((insert: jest.Mock) => insert.mock.calls.length === 0)).toBe(true);
      expect(oldSender.insertDTMF).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    });

    describe("R-117 an action made at any point of a recovery fails at once, and nothing of it is ever sent", () => {
      const ACTIONS = ["hangupConnection", "acceptStream", "declineStream", "requestOutboundConnection"];
      const actAll = async () =>
        (
          await Promise.all([
            settled(brtc.hangupConnection("call-1", EndpointType.CALL_ID)),
            settled(brtc.acceptStream()),
            settled(brtc.declineStream()),
            settled(brtc.requestOutboundConnection("+15551234567", EndpointType.PHONE_NUMBER)),
            settled(brtc.publish({ audio: true })),
          ])
        ).forEach(expectRecovering);
      const sentAnywhere = () => mockGateway.clients.flatMap((client) => methods(client)).filter((m: string) => ACTIONS.includes(m));

      test("R-117 (a) in a pause between attempts; the recovery then brings the call back", async () => {
        mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
        lastClient().drop(1006);
        lastClient().fail("network down");
        await actAll();
        await jest.advanceTimersByTimeAsync(P);
        lastClient().open();
        await flush();

        expect(recovered).toHaveBeenCalledTimes(1);
        expect(sentAnywhere()).toEqual([]);
      });

      test("R-117 (b) while an attempt's socket opens; the recovery then brings back no stream", async () => {
        mockGateway.subscribeTracks = [];
        lastClient().drop(1006);
        await actAll();
        lastClient().open();
        await flush();

        expect(unavailable).toHaveBeenCalledTimes(1);
        expect(sentAnywhere()).toEqual([]);
      });

      test("R-117 (c) while waiting for the recoverSession reply; the recovery then brings the call back", async () => {
        mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
        mockGateway.held.add("recoverSession");
        lastClient().drop(1006);
        lastClient().open();
        await flush();
        await actAll();
        mockGateway.held.clear();
        mockGateway.releases.forEach((release) => release());
        await flush();

        expect(recovered).toHaveBeenCalledTimes(1);
        expect(sentAnywhere()).toEqual([]);
      });

      test("R-117 (d) after recovered: true, while the rebuilt peers connect; the recovery then completes", async () => {
        mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
        mockGateway.peerState = "connecting";
        await loseAndRecover();
        expect((brtc as any).signaling.isRebuilding).toBe(true);
        await actAll();
        for (const pc of currentPeers()) {
          await pc.setState("connected");
        }
        await flush();

        expect(recovered).toHaveBeenCalledTimes(1);
        expect(sentAnywhere()).toEqual([]);
      });

      test("R-117 (a) in a pause; the recovery then ends in the terminal error", async () => {
        lastClient().drop(1006);
        lastClient().fail("network down");
        await actAll();
        await jest.advanceTimersByTimeAsync(P);
        await failEveryAttempt();

        expect(onError).toHaveBeenCalledTimes(1);
        expect(sentAnywhere()).toEqual([]);
      });
    });

    test("R-117 an action made in the same tick as the loss fails the same way", async () => {
      const socket = lastClient();
      socket.drop(1006);
      const hangup = brtc.hangupConnection("call-1", EndpointType.CALL_ID);

      expectRecovering(await settled(hangup));
      expect(methods(socket)).not.toContain("hangupConnection");
    });

    test("R-117 (d) an action made after recoverSession was answered, while the new peers are still connecting, fails the same way", async () => {
      mockGateway.peerState = "connecting";
      await loseAndRecover();
      expect((brtc as any).signaling.isRebuilding).toBe(true);

      expectRecovering(await settled(brtc.hangupConnection("call-1", EndpointType.CALL_ID)));
      expect(methods(lastClient())).not.toContain("hangupConnection");
    });

    test("R-117 (e) an action made after the recovery completes is sent at once, and nothing made during it is sent with it", async () => {
      lastClient().drop(1006);
      expectRecovering(await settled(brtc.hangupConnection("call-1", EndpointType.CALL_ID)));
      lastClient().open();
      await flush();
      expect(recovered).toHaveBeenCalledTimes(1);

      await expect(brtc.hangupConnection("call-1", EndpointType.CALL_ID)).resolves.toEqual({ result: "hungup" });
      expect(methods(lastClient()).filter((m: string) => m === "hangupConnection")).toHaveLength(1);
    });

    describe("R-117 (f) an action in flight across the loss: its request is written on no socket of the recovery, and is not sent later", () => {
      const offersOn = (client: any) => client.calls.filter((call: any) => call.method === "offerSdp");
      // getUserMedia answers only when the test grants it
      const pendingMicrophone = () => {
        const mic = localTrack("mic-captured");
        let grant!: () => void;
        getUserMedia.mockReturnValue(new Promise((resolve) => (grant = () => resolve(new FakeMediaStream("captured", [mic])))));
        return { mic, grant: () => grant() };
      };
      // The current socket is lost; the next attempt's socket opens and waits for its recoverSession reply
      async function loseAndAwaitReply() {
        mockGateway.held.add("recoverSession");
        lastClient().drop(1006);
        const attempt = lastClient();
        attempt.open();
        await flush();
        return attempt;
      }
      async function answerRecoverSession() {
        mockGateway.held.clear();
        mockGateway.releases.splice(0).forEach((release) => release());
        await flush();
      }

      test("R-117 (f) publish() waiting for the microphone at the loss, granted before the recoverSession reply: fails with the recovering error, no offer on the attempt's socket, the capture stopped, nothing republished", async () => {
        const { mic, grant } = pendingMicrophone();
        const publishing = settled(brtc.publish({ audio: true }));
        await flush();
        const attempt = await loseAndAwaitReply();

        grant();
        expectRecovering(await publishing);
        expect(offersOn(attempt)).toEqual([]);
        expect(mic.stop).toHaveBeenCalled();

        await answerRecoverSession();
        expect(recovered).toHaveBeenCalledTimes(1);
        // The rebuild's own requests only: recoverSession and its answers; no offer (nothing to republish)
        expect(methods(attempt)).toEqual(["recoverSession", "answerSdp", "answerSdp"]);
        expect(currentPeers()[0].transceivers).toEqual([]);
      });

      test("R-117 (f) publish() whose wait for the microphone outlasts the whole recovery: fails with the not-connected error, never sent, not presented at the next loss", async () => {
        const { mic, grant } = pendingMicrophone();
        const publishing = settled(brtc.publish({ audio: true }));
        await flush();
        await loseAndRecover();
        expect(recovered).toHaveBeenCalledTimes(1);
        const attempt = lastClient();

        grant();
        const outcome = await publishing;
        expect(outcome.error).toBeInstanceOf(BandwidthRtcError);
        expect(outcome.error.message).toBe('Cannot call "offerSdp": not connected');
        expect(offersOn(attempt)).toEqual([]);
        expect(mic.stop).toHaveBeenCalled();

        await loseAndRecover();
        expect(lastClient().calls[0].params.publishStreamIds).toEqual([]);
      });

      test("R-117 (d) (f) publish() whose microphone is granted after recovered: true, while the rebuild has no publishing connection yet: fails with the recovering error, never 'call connect() first', and is not sent later", async () => {
        const { mic, grant } = pendingMicrophone();
        const publishing = settled(brtc.publish({ audio: true }));
        await flush();
        // The rebuild stops after taking the old publishing connection down: the new one's offer is
        // still being applied when the microphone answers
        let publishOfferApplied!: () => void;
        const realSetRemote = FakePeerConnection.prototype.setRemoteDescription;
        const setRemote = jest.spyOn(FakePeerConnection.prototype, "setRemoteDescription").mockImplementation(function (this: any, description: any) {
          if (description.sdp === "v=0 publish-offer") {
            return new Promise<void>((resolve) => (publishOfferApplied = resolve));
          }
          return realSetRemote.call(this, description);
        });
        await loseAndRecover();
        expect((brtc as any).signaling.isRebuilding).toBe(true);
        expect((brtc as any).publishingPeerConnection).toBeUndefined();
        const attempt = lastClient();

        grant();
        expectRecovering(await publishing);
        expect(mic.stop).toHaveBeenCalled();

        setRemote.mockRestore();
        publishOfferApplied();
        await flush();
        expect(recovered).toHaveBeenCalledTimes(1);
        expect(offersOn(attempt)).toEqual([]);
        expect(currentPeers()[0].transceivers).toEqual([]);
      });

      test("R-117 (d) the other actions in the same window (recovered: true, no publishing connection yet): the call actions fail with the recovering error, unpublish() releases locally, DTMF plays nothing, getCallStats() answers", async () => {
        const local = await publishLocal("local-1");
        let publishOfferApplied!: () => void;
        const realSetRemote = FakePeerConnection.prototype.setRemoteDescription;
        const setRemote = jest.spyOn(FakePeerConnection.prototype, "setRemoteDescription").mockImplementation(function (this: any, description: any) {
          if (description.sdp === "v=0 publish-offer") {
            return new Promise<void>((resolve) => (publishOfferApplied = resolve));
          }
          return realSetRemote.call(this, description);
        });
        await loseAndRecover();
        expect((brtc as any).publishingPeerConnection).toBeUndefined();
        const attempt = lastClient();

        (
          await Promise.all([
            settled(brtc.hangupConnection("call-1", EndpointType.CALL_ID)),
            settled(brtc.acceptStream()),
            settled(brtc.declineStream()),
            settled(brtc.requestOutboundConnection("+15551234567", EndpointType.PHONE_NUMBER)),
            settled(brtc.publish(new FakeMediaStream("local-2", [localTrack("mic-local-2")]) as any)),
          ])
        ).forEach(expectRecovering);
        expect(brtc.sendDtmf("5")).toBeUndefined();
        await expect(brtc.unpublish("local-1")).resolves.toBeUndefined();
        expect(local.getTracks()[0].stop).toHaveBeenCalled();
        // The fake connections have no getStats of their own
        peerConnections.forEach((pc) => (pc.getStats = async () => new Map()));
        await expect(brtc.getCallStats()).resolves.toBeDefined();

        setRemote.mockRestore();
        publishOfferApplied();
        await flush();
        expect(recovered).toHaveBeenCalledTimes(1);
        expect(methods(attempt).filter((m: string) => !["recoverSession", "answerSdp"].includes(m))).toEqual([]);
      });

      test("R-117 (f) R-135 publish() waiting for the publish lock at the loss: fails with the recovering error, not presented or republished; the publish whose offer was written is kept and completes once republished", async () => {
        // local-1's offer is written on the session's socket and its reply is lost with that socket
        mockGateway.unanswered.add("offerSdp");
        const first = settled(publishLocal("local-1"));
        await flush();
        const second = settled(publishLocal("local-2"));
        await flush();
        mockGateway.unanswered.clear();
        lastClient().drop(1006);
        const attempt = lastClient();

        expectRecovering(await second);
        expect(offersOn(attempt)).toEqual([]);
        attempt.open();
        await flush();

        expect(recovered).toHaveBeenCalledTimes(1);
        expect(attempt.calls[0].params.publishStreamIds).toEqual(["local-1"]);
        expect(currentPeers()[0].transceivers.map((t: any) => t.streams[0].id)).toEqual(["local-1"]);
        expect((await first).value?.id).toBe("local-1");
      });

      test("R-117 (f) publish() of the app's stream waiting for its offer to be created at the loss: fails with the recovering error, no offer on the attempt's socket, the app's tracks not stopped, nothing republished", async () => {
        const pc = currentPeers()[0];
        let offerCreated!: () => void;
        pc.createOffer = () => new Promise((resolve) => (offerCreated = () => resolve({ type: "offer", sdp: "v=0 offer" })));
        const local = new FakeMediaStream("local-2", [localTrack("mic-local-2")]);
        const publishing = settled(brtc.publish(local as any));
        await flush();
        const attempt = await loseAndAwaitReply();

        offerCreated();
        expectRecovering(await publishing);
        expect(offersOn(attempt)).toEqual([]);
        expect(local.getTracks()[0].stop).not.toHaveBeenCalled();

        await answerRecoverSession();
        expect(recovered).toHaveBeenCalledTimes(1);
        // The rebuild's own requests only: recoverSession and its answers; no offer (nothing to republish)
        expect(methods(attempt)).toEqual(["recoverSession", "answerSdp", "answerSdp"]);
        expect(currentPeers()[0].transceivers).toEqual([]);
      });

      test("R-117 (f) R-62 unpublish() waiting for the publish peer at the loss, which connects before the recoverSession reply: resolves with its local release, as during a recovery, and no offer on the attempt's socket", async () => {
        const local = await publishLocal("local-1");
        const pc = currentPeers()[0];
        pc.connectionState = "connecting";
        const unpublishing = settled(brtc.unpublish("local-1"));
        await flush();
        expect(local.getTracks()[0].stop).toHaveBeenCalled();
        const attempt = await loseAndAwaitReply();
        expect(attempt.calls[0].params.publishStreamIds).toEqual([]);

        pc.connectionState = "connected";
        await jest.advanceTimersByTimeAsync(100);
        expect(await unpublishing).toEqual({ value: undefined });
        expect(offersOn(attempt)).toEqual([]);

        await answerRecoverSession();
        expect(recovered).toHaveBeenCalledTimes(1);
        // The rebuild's own requests only: recoverSession and its answers; no offer (nothing to republish)
        expect(methods(attempt)).toEqual(["recoverSession", "answerSdp", "answerSdp"]);
      });

      test("R-117 (f) the diagnostics batch is not written on an attempt's socket before its recoverSession reply; after the recovery it is", async () => {
        const attempt = await loseAndAwaitReply();
        await jest.advanceTimersByTimeAsync(300_000);
        expect(attempt.notifications).toEqual([]);

        await answerRecoverSession();
        expect(recovered).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(300_000);
        expect(attempt.notifications).toEqual(["deviceDiagnostics"]);
      });

      // The gateway's re-offer came on the lost socket; the SDK was still applying it when the
      // connection went. Its answer is dropped, like an offer found stale at the gate.
      async function answerStraddlesLoss(peerIndex: number, offer: object) {
        const pc = currentPeers()[peerIndex];
        let answerCreated!: () => void;
        pc.createAnswer = () => new Promise((resolve) => (answerCreated = () => resolve({ type: "answer", sdp: "v=0 answer" })));
        lastClient().emit("sdpOffer", offer);
        await flush();
        const attempt = await loseAndAwaitReply();
        answerCreated();
        await flush();
        return attempt;
      }

      test("R-117 (f) a subscribe re-offer being applied at the loss: its answerSdp is not written on the attempt's socket; the recovery completes", async () => {
        const attempt = await answerStraddlesLoss(1, { sdpOffer: "v=0 subscribe-reoffer", sdpRevision: ++revision });
        expect(methods(attempt)).toEqual(["recoverSession"]);

        await answerRecoverSession();
        expect(recovered).toHaveBeenCalledTimes(1);
        // The rebuild's own answers only
        expect(methods(attempt)).toEqual(["recoverSession", "answerSdp", "answerSdp"]);
      });

      test("R-117 (f) a publish re-offer being applied at the loss: its answerSdp is not written on the attempt's socket; the recovery completes", async () => {
        const attempt = await answerStraddlesLoss(0, { peerType: "publish", sdpOffer: "v=0 publish-reoffer", sdpRevision: 1 });
        expect(methods(attempt)).toEqual(["recoverSession"]);

        await answerRecoverSession();
        expect(recovered).toHaveBeenCalledTimes(1);
        expect(methods(attempt)).toEqual(["recoverSession", "answerSdp", "answerSdp"]);
      });

      test("R-117 (f) a rebuild's republish waiting for its publish peer when the connection is lost again: its offer is not written on the next attempt's socket", async () => {
        await publishLocal("local-1");
        mockGateway.peerState = "connecting";
        await loseAndRecover();
        expect((brtc as any).signaling.isRebuilding).toBe(true);
        const rebuilt = currentPeers()[0];
        expect(offersOn(lastClient())).toEqual([]);

        lastClient().drop(1006);
        await jest.advanceTimersByTimeAsync(P);
        // The next attempt's socket opens and waits for its recoverSession answer
        mockGateway.held.add("recoverSession");
        const attempt = lastClient();
        attempt.open();
        await flush();
        rebuilt.connectionState = "connected";
        await jest.advanceTimersByTimeAsync(100);
        expect(offersOn(attempt)).toEqual([]);

        mockGateway.peerState = "connected";
        await answerRecoverSession();
        expect(recovered).toHaveBeenCalledTimes(1);
        // The second rebuild re-publishes local-1 itself, once, after its answer
        expect(offersOn(attempt)).toHaveLength(1);
      });
    });

    test("R-62 unpublish during the recovery releases local media at once; later attempts omit it", async () => {
      const local = await publishLocal("local-1");
      await publishLocal("local-2");
      lastClient().drop(1006);
      lastClient().fail("network down");

      await brtc.unpublish("local-1");
      expect(local.getTracks()[0].stop).toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(P);
      lastClient().open();
      await flush();

      expect(lastClient().calls[0].params.publishStreamIds).toEqual(["local-2"]);
      expect(currentPeers()[0].transceivers.map((t: any) => t.streams[0].id)).toEqual(["local-2"]);
    });

    test("R-66 disconnect() during a recovery that then succeeds: returns at once, stops media, leaves", async () => {
      const local = await publishLocal("local-1");
      lastClient().drop(1006);

      expect(brtc.disconnect()).toBeUndefined();
      expect(local.getTracks()[0].stop).toHaveBeenCalled();

      const attempt = lastClient();
      attempt.open();
      await flush();

      expect(attempt.notifications.filter((method: string) => method !== "deviceDiagnostics")).toEqual(["leave"]);
      expect(methods(attempt)).toEqual(["recoverSession"]);
      expect(onError).not.toHaveBeenCalled();
      expect([unavailable, recovered].map((m) => m.mock.calls.length)).toEqual([0, 0]);
    });

    test("R-66 disconnect() after the session is recovered but before its new peers connect: leaves at once, and nothing comes back", async () => {
      mockGateway.peerState = "connecting";
      await loseAndRecover();
      const attempt = lastClient();
      expect((brtc as any).signaling.isRebuilding).toBe(true);

      expect(brtc.disconnect()).toBeUndefined();

      expect(attempt.notifications.filter((method: string) => method !== "deviceDiagnostics")).toEqual(["leave"]);
      expect(attempt.ready).toBe(false);
      for (const pc of currentPeers()) {
        await pc.setState("connected");
      }
      await jest.advanceTimersByTimeAsync(W);
      expect((brtc as any).signaling.isRecovering).toBe(false);
      expect(peerConnections.every((pc) => pc.closed)).toBe(true);
      expect(mockGateway.clients).toHaveLength(2);
      expect([available, recovered, onError].map((m) => m.mock.calls.length)).toEqual([1, 0, 0]);
    });

    test("R-66 disconnect() while the recovered session's peers are being built: leaves, and the build stops without keeping a peer", async () => {
      mockGateway.unanswered.add("answerSdp");
      lastClient().drop(1006);
      lastClient().open();
      await flush();
      const attempt = lastClient();
      // The publishing connection's answer is still on its way
      expect(methods(attempt)).toEqual(["recoverSession", "answerSdp"]);

      brtc.disconnect();
      await jest.advanceTimersByTimeAsync(W);

      expect(attempt.notifications.filter((method: string) => method !== "deviceDiagnostics")).toEqual(["leave"]);
      expect(methods(attempt)).toEqual(["recoverSession", "answerSdp"]);
      expect(peerConnections.every((pc) => pc.closed)).toBe(true);
      expect(mockGateway.clients).toHaveLength(2);
      expect([available, recovered, onError].map((m) => m.mock.calls.length)).toEqual([1, 0, 0]);
    });

    test("R-79 disconnect() from inside onStreamUnavailable when the window ends: the other stream gets no callback, no leave, no terminal error", async () => {
      await connectInTwoCalls();
      const session = mockGateway.clients.slice(-1);
      unavailable.mockImplementation(() => brtc.disconnect());
      lastClient().drop(1006);
      while (lastClient().listenerCount("error") > 0) {
        session.push(lastClient());
        lastClient().fail("network down");
        await jest.advanceTimersByTimeAsync(P);
      }
      await jest.advanceTimersByTimeAsync(W);

      expect(session).toHaveLength(1 + W / P);
      expect(unavailable).toHaveBeenCalledTimes(1);
      expect(session.some((client) => client.notifications.includes("leave"))).toBe(false);
      expect(onError).not.toHaveBeenCalled();
    });

    test("R-117 (e) a hang-up and an outbound request made from inside onStreamRecovered run at once: the session is back before it fires", async () => {
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      let fromRecovered: Promise<any> | undefined;
      recovered.mockImplementation(() => {
        fromRecovered = Promise.all([
          brtc.hangupConnection("call-1", EndpointType.CALL_ID),
          brtc.requestOutboundConnection("+15551234567", EndpointType.PHONE_NUMBER),
        ]);
      });
      await loseAndRecover();
      await expect(fromRecovered).resolves.toEqual([{ result: "hungup" }, { accepted: true }]);
    });

    describe("R-115 no callback of any kind after disconnect() returned during a recovery", () => {
      const callbacks = () => [available, unavailable, recovered, onError, onReady].map((m) => m.mock.calls.length);
      let before: number[];

      // Two call streams and one published stream; the connection is lost and the app disconnects
      // The sockets of this session: the old one's leave, from connectInTwoCalls, is not this session's
      let session: any[];

      async function lostThenDisconnected() {
        await connectInTwoCalls();
        session = mockGateway.clients.slice(-1);
        await publishLocal("local-1");
        mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "a-2", mid: "1" }];
        lastClient().drop(1006);
        expect(brtc.disconnect()).toBeUndefined();
        before = callbacks();
      }

      test("R-115 (a) the leave is delivered on a later attempt", async () => {
        await lostThenDisconnected();
        lastClient().fail("network down");
        await jest.advanceTimersByTimeAsync(P);
        const attempt = lastClient();
        attempt.open();
        await flush();
        await jest.advanceTimersByTimeAsync(W);

        expect(attempt.notifications.filter((m: string) => m !== "deviceDiagnostics")).toEqual(["leave"]);
        expect(methods(attempt)).toEqual(["recoverSession"]);
        expect(callbacks()).toEqual(before);
      });

      test("R-115 (b) the window ends with no attempt answered", async () => {
        await lostThenDisconnected();
        while (lastClient().listenerCount("error") > 0) {
          lastClient().fail("network down");
          await jest.advanceTimersByTimeAsync(P);
        }
        await jest.advanceTimersByTimeAsync(W);

        const sessionClients = mockGateway.clients.slice(mockGateway.clients.indexOf(session[0]));
        expect(sessionClients.length).toBeGreaterThan(W / P);
        expect(sessionClients.some((client) => client.notifications.includes("leave"))).toBe(false);
        expect(callbacks()).toEqual(before);
      });

      test("R-115 (c) a ready and an offer on the recovery socket before the leave is out reach nothing, then the leave follows", async () => {
        await lostThenDisconnected();
        mockGateway.held.add("recoverSession");
        const attempt = lastClient();
        attempt.open();
        await flush();
        attempt.emit("ready", {});
        mockGateway.reofferTracks = [{ streamId: "call-3", trackId: "c-1", mid: "3" }];
        attempt.emit("sdpOffer", { sdpOffer: "v=0 subscribe-reoffer", sdpRevision: 99, trackMetadata: { "c-1": { from: "+15550003333" } } });
        await flush();
        mockGateway.releases.forEach((release) => release());
        await flush();

        expect(attempt.notifications.filter((m: string) => m !== "deviceDiagnostics")).toEqual(["leave"]);
        expect(methods(attempt).filter((m: string) => m === "answerSdp")).toEqual([]);
        expect(callbacks()).toEqual(before);
      });

      test.each([4401, 4409])("R-115 (d) a recovery connect closed with %d ends the background attempts quietly", async (code) => {
        await lostThenDisconnected();
        const attempt = lastClient();
        attempt.open();
        attempt.drop(code);
        const clients = mockGateway.clients.length;
        await jest.advanceTimersByTimeAsync(W);

        expect(mockGateway.clients).toHaveLength(clients);
        expect(callbacks()).toEqual(before);
      });
    });

    test("R-114 connect() after disconnect() during a recovery starts a new session: ready once for it, nothing of the old one", async () => {
      await connectInTwoCalls();
      onReady.mockClear();
      const sessionStart = mockGateway.clients.length - 1;
      lastClient().drop(1006);
      brtc.disconnect();
      const old = mockGateway.clients.slice(sessionStart);
      const counts = [available, unavailable, recovered, onError].map((m) => m.mock.calls.length);

      mockGateway.subscribeTracks = [];
      await connect();

      expect(recoverParam(lastClient())).toBeNull();
      expect(methods(lastClient())[0]).toBe("setMediaPreferences");
      expect(onReady).toHaveBeenCalledTimes(1);
      expect([available, unavailable, recovered, onError].map((m) => m.mock.calls.length)).toEqual(counts);
      expect(old.some((client) => client.notifications.includes("leave"))).toBe(false);
      await jest.advanceTimersByTimeAsync(W);
      expect(onError).not.toHaveBeenCalled();
    });

    test("R-76 disconnect() during a recovery that then succeeds: no callback for the survivor, the ended stream or a new one", async () => {
      brtc.disconnect();
      available.mockClear();
      mockGateway.subscribeTracks = [
        { streamId: "call-1", trackId: "a-1", mid: "1" },
        { streamId: "call-2", trackId: "b-1", mid: "2" },
      ];
      await connect();
      mockGateway.subscribeTracks = [
        { streamId: "call-1", trackId: "a-2", mid: "1" },
        { streamId: "call-3", trackId: "c-1", mid: "3" },
      ];
      lastClient().drop(1006);
      brtc.disconnect();
      const attempt = lastClient();
      attempt.open();
      await flush();
      await jest.advanceTimersByTimeAsync(W);

      expect(attempt.notifications.filter((method: string) => method !== "deviceDiagnostics")).toEqual(["leave"]);
      expect(methods(attempt)).toEqual(["recoverSession"]);
      expect([available, unavailable, recovered, onError].map((m) => m.mock.calls.length)).toEqual([2, 0, 0, 0]);
      expect(mockGateway.clients.filter((client) => recoverParam(client) === null)).toHaveLength(2);
    });

    test("R-77 disconnect() while the rebuild's offerSdp is unanswered: no stream callback and no publish error", async () => {
      await publishLocal("local-1");
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-new", mid: "1" }];
      mockGateway.unanswered.add("offerSdp");
      await loseAndRecover();
      const attempt = lastClient();
      expect(methods(attempt).filter((m: string) => m === "offerSdp")).toHaveLength(1);

      brtc.disconnect();
      await jest.advanceTimersByTimeAsync(W);

      expect(attempt.notifications.filter((method: string) => method !== "deviceDiagnostics")).toEqual(["leave"]);
      expect(methods(attempt).filter((m: string) => m === "offerSdp")).toHaveLength(1);
      expect([available, unavailable, recovered, onError].map((m) => m.mock.calls.length)).toEqual([1, 0, 0, 0]);
      expect(peerConnections.every((pc) => pc.closed)).toBe(true);
    });

    test("R-67 disconnect() during a recovery that then fails: no connect just to leave, no terminal error", async () => {
      lastClient().drop(1006);
      brtc.disconnect();
      while (lastClient().listenerCount("error") > 0) {
        lastClient().fail("network down");
        await jest.advanceTimersByTimeAsync(P);
      }

      expect(mockGateway.clients.slice(1).every((client) => recoverParam(client) !== null)).toBe(true);
      expect(onError).not.toHaveBeenCalled();
      // The held stream is released quietly
      expect([unavailable, recovered].map((m) => m.mock.calls.length)).toEqual([0, 0]);
    });

    describe("R-71 a loss after the setup is answered and before the gateway's first ready is a recovery, and connect() settles with its outcome", () => {
      // A new session whose setMediaPreferences is answered and whose peers are built, with no gateway ready yet
      async function setUpWithoutReady() {
        brtc.disconnect();
        onReady.mockClear();
        let outcome: { value?: any; error?: any } | undefined;
        brtc.connect({ endpointToken: "t" }, {}).then(
          (value) => (outcome = { value }),
          (error) => (outcome = { error }),
        );
        lastClient().open();
        await flush();
        expect(methods(lastClient())).toContain("setMediaPreferences");
        return () => outcome;
      }

      test("R-71 the recovery completes: connect() resolves", async () => {
        const outcome = await setUpWithoutReady();
        mockGateway.subscribeTracks = [];
        lastClient().drop(1006);
        expect(recoverParam(lastClient())).toBe("1");
        expect(outcome()).toBeUndefined();

        lastClient().open();
        await flush();

        expect((brtc as any).signaling.isRecovering).toBe(false);
        expect(outcome()).toEqual({ value: undefined });
      });

      test("R-113 the app's ready fires once, at the first gateway ready of the session, which comes on the recovery socket", async () => {
        await setUpWithoutReady();
        mockGateway.subscribeTracks = [];
        lastClient().drop(1006);
        const attempt = lastClient();
        attempt.open();
        await flush();
        expect(onReady).not.toHaveBeenCalled();

        attempt.emit("ready", { endpointId: "e-1" });
        attempt.emit("ready", { endpointId: "e-1" });
        await flush();

        expect(onReady.mock.calls).toEqual([[{ endpointId: "e-1" }]]);
      });

      test("R-113 R-115 no ready after disconnect(), even when the session never had one", async () => {
        await setUpWithoutReady();
        lastClient().drop(1006);
        brtc.disconnect();
        const attempt = lastClient();
        attempt.open();
        attempt.emit("ready", { endpointId: "e-1" });
        await flush();

        expect(onReady).not.toHaveBeenCalled();
      });

      test("R-71 the recovery fails: connect() rejects with the terminal CONNECTION_LOST", async () => {
        const outcome = await setUpWithoutReady();
        lastClient().drop(1006);
        await failEveryAttempt();

        expect(outcome()?.error).toMatchObject({ terminal: true, code: BandwidthRtcErrorCode.CONNECTION_LOST });
      });
    });

    test("R-71 connect() during a recovery starts nothing and resolves when the recovery completes", async () => {
      lastClient().drop(1006);
      const connecting = brtc.connect({ endpointToken: "t2" });
      expect(mockGateway.clients).toHaveLength(2);
      lastClient().open();
      await flush();

      await expect(connecting).resolves.toBeUndefined();
      expect(mockGateway.clients).toHaveLength(2);
      expect(recovered).toHaveBeenCalledTimes(1);
    });
  });

  describe("R-134 a peer connection the SDK closes while an offer is being applied on it leaves no lock held", () => {
    // Browsers never settle setRemoteDescription, createAnswer, setLocalDescription or createOffer
    // (Firefox: getStats too) that are in flight when the connection is closed. This makes one such
    // step on a fake connection stay pending for good, whatever happens to the connection.
    const hangOn = (pc: any, method: string, sdp?: string) => {
      const original = pc[method].bind(pc);
      pc[method] = (...args: any[]) => (sdp === undefined || args[0]?.sdp === sdp ? new Promise(() => {}) : original(...args));
    };
    const offersOn = (client: any) => client.calls.filter((call: any) => call.method === "offerSdp");
    const answersOn = (client: any) => client.calls.filter((call: any) => call.method === "answerSdp");

    test("R-134 disconnect() while a subscribe re-offer is being applied, then connect() on the same instance: the new session's offer is applied and answered, and its call announced", async () => {
      hangOn(currentPeers()[1], "setRemoteDescription", "v=0 subscribe-reoffer");
      lastClient().emit("sdpOffer", { sdpOffer: "v=0 subscribe-reoffer", sdpRevision: ++revision });
      await flush();
      expect((brtc as any).offersInProgress).toBe(1);

      brtc.disconnect();
      await flush();
      available.mockClear();
      mockGateway.subscribeTracks = [];
      await connect();
      const session = lastClient();
      const setupAnswers = answersOn(session).length;
      await reoffer([{ streamId: "call-2", trackId: "b-1", mid: "2" }]);

      expect(available).toHaveBeenCalledTimes(1);
      expect(answersOn(session)).toHaveLength(setupAnswers + 1);
      expect((brtc as any).offersInProgress).toBe(0);
    });

    test("R-138 (c) disconnect() while publish() is creating its offer, then connect(): that publish fails with the publish-failed error, and the next publish goes through", async () => {
      hangOn(currentPeers()[0], "createOffer");
      let settledYet = false;
      const first = settled(publishLocal("local-1")).finally(() => (settledYet = true));
      await flush();

      brtc.disconnect();
      await flush();
      expect(settledYet).toBe(true);
      const outcome = await first;
      expect(outcome.error).toBeInstanceOf(BandwidthRtcError);
      expect(outcome.error.message).toBe("Publish failed: disconnect() was called while publishing");

      await connect();
      await publishLocal("local-2");
      expect(offersOn(lastClient())).toHaveLength(1);
    });

    test("R-134 disconnect() while the answer to a subscribe re-offer waits for its reply, and the socket's close event never comes: connect() on the same instance, and the new session's offer is applied and answered, and its call announced", async () => {
      mockGateway.unanswered.add("answerSdp:subscribe");
      mockGateway.closeEventLost = true;
      const old = lastClient();
      lastClient().emit("sdpOffer", { sdpOffer: "v=0 subscribe-reoffer", sdpRevision: ++revision });
      await flush();
      expect(answersOn(old)).toHaveLength(3);
      expect((brtc as any).offersInProgress).toBe(1);

      brtc.disconnect();
      await flush();
      mockGateway.unanswered.clear();
      available.mockClear();
      mockGateway.subscribeTracks = [];
      await connect();
      const session = lastClient();
      const setupAnswers = answersOn(session).length;
      await reoffer([{ streamId: "call-2", trackId: "b-1", mid: "2" }]);

      expect(available).toHaveBeenCalledTimes(1);
      expect(answersOn(session)).toHaveLength(setupAnswers + 1);
      expect((brtc as any).offersInProgress).toBe(0);
    });

    test("R-138 (d) disconnect() while publish() waits for its offer's reply, and the socket's close event never comes: that publish settles with the not-connected error (its offer was sent, so it is not the publish-failed case), and the next session's publish goes through", async () => {
      mockGateway.unanswered.add("offerSdp");
      mockGateway.closeEventLost = true;
      let settledYet = false;
      const first = settled(publishLocal("local-1")).finally(() => (settledYet = true));
      await flush();
      expect(offersOn(lastClient())).toHaveLength(1);

      brtc.disconnect();
      await flush();
      expect(settledYet).toBe(true);
      const outcome = await first;
      expect(outcome.error).toBeInstanceOf(BandwidthRtcError);
      expect(outcome.error.message).toBe('Cannot call "offerSdp": not connected');

      mockGateway.unanswered.clear();
      await connect();
      await publishLocal("local-2");
      expect(offersOn(lastClient())).toHaveLength(1);
    });

    test("R-138 (e) disconnect() while publish() applies its answer: that publish fails with the publish-failed error, not the peer connection's close", async () => {
      hangOn(currentPeers()[0], "setRemoteDescription", "v=0 answer");
      let settledYet = false;
      const first = settled(publishLocal("local-1")).finally(() => (settledYet = true));
      await flush();
      expect(offersOn(lastClient())).toHaveLength(1);

      brtc.disconnect();
      await flush();
      expect(settledYet).toBe(true);
      const outcome = await first;
      expect(outcome.error).toBeInstanceOf(BandwidthRtcError);
      expect(outcome.error.message).toBe("Publish failed: disconnect() was called while publishing");
    });

    test("R-138 (b) disconnect() while publish() waits for the publish lock, before its connection check: it fails with the publish-failed error and its offer is never written", async () => {
      mockGateway.unanswered.add("offerSdp");
      const first = settled(publishLocal("local-1"));
      await flush();
      const second = settled(publishLocal("local-2"));
      await flush();
      const client = lastClient();
      expect(offersOn(client)).toHaveLength(1);

      brtc.disconnect();
      const [one, two] = await Promise.all([first, second]);

      expect(one.error.message).toBe('Cannot call "offerSdp": not connected');
      expect(two.error).toBeInstanceOf(BandwidthRtcError);
      expect(two.error.message).toBe("Publish failed: disconnect() was called while publishing");
      expect(offersOn(client)).toHaveLength(1);
    });

    test("R-138 (c) disconnect() while publish() waits for the microphone: it fails with the publish-failed error and the media it captured is stopped", async () => {
      const mic = localTrack("mic-captured");
      let grant!: () => void;
      getUserMedia.mockReturnValue(new Promise((resolve) => (grant = () => resolve(new FakeMediaStream("captured", [mic])))));
      const publishing = settled(brtc.publish({ audio: true }));
      await flush();

      brtc.disconnect();
      grant();
      const outcome = await publishing;
      expect(outcome.error).toBeInstanceOf(BandwidthRtcError);
      expect(outcome.error.message).toBe("Publish failed: disconnect() was called while publishing");
      expect(mic.stop).toHaveBeenCalled();
      expect(offersOn(lastClient())).toEqual([]);
    });

    test("R-134 a recovery while a gateway publish re-offer is being applied on the old publishing connection: the rebuild closes that connection, its republish is not held at the publish lock, and the recovery completes", async () => {
      await publishLocal("local-1");
      hangOn(currentPeers()[0], "setRemoteDescription", "v=0 publish-reoffer");
      lastClient().emit("sdpOffer", { peerType: "publish", sdpOffer: "v=0 publish-reoffer", sdpRevision: 1 });
      await flush();

      await loseAndRecover();

      expect(recovered).toHaveBeenCalledTimes(1);
      // The rebuild's republish of local-1
      expect(offersOn(lastClient())).toHaveLength(1);
      expect((brtc as any).offersInProgress).toBe(0);
    });
  });

  describe("R-135 a publish() whose offer was written and whose answer was lost with the connection is kept, republished, and completes with the recovery", () => {
    const offersOn = (client: any) => client.calls.filter((call: any) => call.method === "offerSdp");
    // publish() of input writes its offer on the session's socket; the answer never comes, and the
    // connection is then lost. Returns the publish's outcome and whether it has settled yet.
    async function publishWrittenThenLost(input: any) {
      mockGateway.unanswered.add("offerSdp");
      const state = { settled: 0 };
      const publishing = settled(brtc.publish(input)).finally(() => state.settled++);
      await flush();
      const old = lastClient();
      expect(offersOn(old)).toHaveLength(1);
      mockGateway.unanswered.clear();
      old.drop(1006);
      await flush();
      return { publishing, state };
    }
    const appStream = (id: string) => new FakeMediaStream(id, [localTrack(`mic-${id}`)]);
    const capturedStream = () => {
      const mic = localTrack("mic-captured");
      getUserMedia.mockResolvedValue(new FakeMediaStream("captured", [mic]));
      return mic;
    };

    test("R-135 (a) at the loss publish() does not fail: it stays pending while the recovery runs", async () => {
      const { state } = await publishWrittenThenLost(appStream("local-1"));
      expect(state.settled).toBe(0);

      mockGateway.held.add("recoverSession");
      lastClient().open();
      await flush();
      expect(state.settled).toBe(0);
    });

    test("R-135 (b) its stream is kept, presented in recoverSession and republished once by the recovery, with no second stream", async () => {
      await publishWrittenThenLost(appStream("local-1"));
      const attempt = lastClient();
      attempt.open();
      await flush();

      expect(attempt.calls[0].params.publishStreamIds).toEqual(["local-1"]);
      expect(offersOn(attempt)).toHaveLength(1);
      expect(currentPeers()[0].transceivers.map((t: any) => t.streams[0].id)).toEqual(["local-1"]);
      expect([...(brtc as any).publishedStreams.keys()]).toEqual(["local-1"]);
    });

    test("R-135 (c) once the recovery has republished it, publish() completes with that same stream; no unavailable notice; the session callbacks as today", async () => {
      const reconnecting = jest.fn();
      const reconnected = jest.fn();
      brtc.onReconnecting(reconnecting);
      brtc.onReconnected(reconnected);
      const local = appStream("local-1");
      const { publishing, state } = await publishWrittenThenLost(local);
      lastClient().open();
      await flush();

      const outcome = await publishing;
      expect(outcome.error).toBeUndefined();
      expect(outcome.value.mediaStream).toBe(local);
      expect(state.settled).toBe(1);
      expect(unavailable).not.toHaveBeenCalled();
      expect([reconnecting.mock.calls.length, reconnected.mock.calls.length]).toEqual([1, 1]);
    });

    test("R-135 (d) if the recovery ends for good, publish() fails with the terminal error and the media the SDK captured for it is released", async () => {
      const mic = capturedStream();
      const { publishing } = await publishWrittenThenLost({ audio: true });
      await failEveryAttempt();

      const outcome = await publishing;
      expect(outcome.error).toBeInstanceOf(BandwidthRtcError);
      expect(outcome.error.code).toBe(BandwidthRtcErrorCode.CONNECTION_LOST);
      expect(outcome.error.terminal).toBe(true);
      expect(mic.stop).toHaveBeenCalled();
      expect((brtc as any).publishedStreams.size).toBe(0);
    });

    describe("R-135 (d) a final close (4409) while publish() is in progress, the session ends for good: publish() fails with that terminal error, leaving nothing published or captured", () => {
      const expectTerminalAndReleased = (outcome: any, mic: any) => {
        expect(outcome.error).toBeInstanceOf(BandwidthRtcError);
        expect(outcome.error.terminal).toBe(true);
        expect(outcome.error.code).toBe(BandwidthRtcErrorCode.CONNECTION_CLOSED);
        expect(onError.mock.calls.map(([error]: any[]) => error)).toContain(outcome.error);
        expect(mic.stop).toHaveBeenCalled();
        expect((brtc as any).publishedStreams.size).toBe(0);
      };

      test("R-135 (d) its offer was sent and waits for the answer", async () => {
        const mic = capturedStream();
        mockGateway.unanswered.add("offerSdp");
        const publishing = settled(brtc.publish({ audio: true }));
        await flush();
        expect(offersOn(lastClient())).toHaveLength(1);

        lastClient().drop(4409);
        await flush();
        expectTerminalAndReleased(await publishing, mic);
      });

      test("R-135 (d) it applies its answer", async () => {
        const mic = capturedStream();
        const pc = currentPeers()[0];
        const original = pc.setRemoteDescription.bind(pc);
        pc.setRemoteDescription = (d: any) => (d?.sdp === "v=0 answer" ? new Promise(() => {}) : original(d));
        const publishing = settled(brtc.publish({ audio: true }));
        await flush();
        expect(offersOn(lastClient())).toHaveLength(1);

        lastClient().drop(4409);
        await flush();
        expectTerminalAndReleased(await publishing, mic);
      });

      test("R-135 (d) it waits for the microphone", async () => {
        const mic = localTrack("mic-captured");
        let grant!: () => void;
        getUserMedia.mockReturnValue(new Promise((resolve) => (grant = () => resolve(new FakeMediaStream("captured", [mic])))));
        const publishing = settled(brtc.publish({ audio: true }));
        await flush();

        lastClient().drop(4409);
        await flush();
        grant();
        expectTerminalAndReleased(await publishing, mic);
      });
    });

    test("R-138 (f) R-135 (e) disconnect() while it is pending: publish() fails with the not-connected error and its media is released", async () => {
      const mic = capturedStream();
      const { publishing } = await publishWrittenThenLost({ audio: true });
      brtc.disconnect();

      const outcome = await publishing;
      expect(outcome.error).toBeInstanceOf(BandwidthRtcError);
      expect(outcome.error.message).toBe('Cannot call "offerSdp": not connected');
      expect(mic.stop).toHaveBeenCalled();
      expect((brtc as any).publishedStreams.size).toBe(0);
    });

    test("R-135 (f) a second loss during the recovery: publish() stays pending across it and completes once, when the recovery completes", async () => {
      const local = appStream("local-1");
      mockGateway.peerState = "connecting";
      const { publishing, state } = await publishWrittenThenLost(local);
      lastClient().open();
      await flush();
      // The rebuilt publish peer connects, so the rebuild re-publishes; the subscribing one does not,
      // so the recovery is not complete when the second loss comes
      currentPeers()[0].connectionState = "connected";
      await jest.advanceTimersByTimeAsync(100);
      expect((brtc as any).signaling.isRebuilding).toBe(true);
      expect(state.settled).toBe(0);

      lastClient().drop(1006);
      await jest.advanceTimersByTimeAsync(P);
      expect(state.settled).toBe(0);
      mockGateway.peerState = "connected";
      const attempt = lastClient();
      attempt.open();
      await flush();

      expect(attempt.calls[0].params.publishStreamIds).toEqual(["local-1"]);
      const outcome = await publishing;
      expect(outcome.value.mediaStream).toBe(local);
      expect(state.settled).toBe(1);
    });

    test("R-135 (h) the recovery completes but the republish of that stream fails: publish() fails once with that republish error, and the stream is taken off the peer, not stopped", async () => {
      const local = appStream("local-1");
      const { publishing, state } = await publishWrittenThenLost(local);
      mockGateway.failOfferSdp = true;
      lastClient().open();
      await flush();

      expect(recovered).toHaveBeenCalledTimes(1);
      const outcome = await publishing;
      expect(outcome.error).toBeInstanceOf(BandwidthRtcError);
      expect(outcome.error.code).toBe(BandwidthRtcErrorCode.REPUBLISH_FAILED);
      expect(onError.mock.calls.map(([error]: any[]) => error)).toContain(outcome.error);
      expect(state.settled).toBe(1);
      expect(local.getTracks()[0].stop).not.toHaveBeenCalled();
      expect((brtc as any).publishedStreams.size).toBe(0);
    });

    test("R-135 (i) the stream is unpublished while its publish() is pending: publish() fails with the not-connected error and the recovery does not offer it", async () => {
      const { publishing } = await publishWrittenThenLost(appStream("local-1"));
      await brtc.unpublish();
      const outcome = await publishing;
      expect(outcome.error).toBeInstanceOf(BandwidthRtcError);
      expect(outcome.error.message).toBe('Cannot call "offerSdp": not connected');

      const attempt = lastClient();
      attempt.open();
      await flush();
      expect(attempt.calls[0].params.publishStreamIds).toEqual([]);
      expect(offersOn(attempt)).toEqual([]);
    });

    test("R-135 (i) by the app's own stream: unpublish(id) while its publish() is pending fails that publish() with the not-connected error", async () => {
      const { publishing } = await publishWrittenThenLost(appStream("local-1"));
      await brtc.unpublish("local-1");
      expect((await publishing).error?.message).toBe('Cannot call "offerSdp": not connected');
    });

    test("R-135 (g) nothing else is kept: a hang-up waiting for its reply at the same loss fails and is never sent again", async () => {
      mockGateway.unanswered.add("hangupConnection");
      const hangup = settled(brtc.hangupConnection("call-1", EndpointType.CALL_ID));
      const { publishing } = await publishWrittenThenLost(appStream("local-1"));
      lastClient().open();
      await flush();

      expect((await hangup).error).toBeDefined();
      expect((await publishing).value).toBeDefined();
      const hangups = mockGateway.clients.flatMap((client) => methods(client)).filter((m: string) => m === "hangupConnection");
      expect(hangups).toHaveLength(1);
    });
  });

  describe("R-136 (g) disconnect() while connect() waits for the gateway's ready: connect() rejects at once with the not-connected error", () => {
    // A new connect() whose setup is answered, with no ready yet
    async function connectAwaitingReady() {
      brtc.disconnect();
      const state = { outcome: undefined as { value?: any; error?: any } | undefined };
      settled(brtc.connect({ endpointToken: "t" })).then((outcome) => (state.outcome = outcome));
      lastClient().open();
      await flush();
      expect(methods(lastClient())).toContain("setMediaPreferences");
      expect(state.outcome).toBeUndefined();
      return state;
    }

    test("R-136 (g) the setup is answered and ready has not come: disconnect() rejects connect() with the not-connected error, and onError hears nothing", async () => {
      const state = await connectAwaitingReady();
      onError.mockClear();

      brtc.disconnect();
      await flush();

      expect(state.outcome?.error).toBeInstanceOf(BandwidthRtcError);
      expect(state.outcome?.error.message).toBe("Not connected: disconnected");
      expect(onError).not.toHaveBeenCalled();
      expect(onReady).not.toHaveBeenCalledTimes(2);
    });

    test("R-136 (g) R-71 the connection was lost before ready, so connect() waits on the recovery: disconnect() rejects it at once with the not-connected error", async () => {
      const state = await connectAwaitingReady();
      lastClient().drop(1006);
      await flush();
      expect((brtc as any).signaling.isRecovering).toBe(true);
      onError.mockClear();

      brtc.disconnect();
      await flush();

      expect(state.outcome?.error).toBeInstanceOf(BandwidthRtcError);
      expect(state.outcome?.error.message).toBe("Not connected: disconnected");
      expect(onError).not.toHaveBeenCalled();
    });
  });

  describe("errors", () => {
    test.each([
      ["R-05", 4401],
      ["R-06", 4409],
    ])("%s close code %d: streamUnavailable per call stream, then one terminal error", async (_id, code) => {
      const appStream = appStreamOf();

      lastClient().drop(code);

      expect(unavailable.mock.calls.map(([event]) => event.mediaStream)).toEqual([appStream]);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0][0]).toMatchObject({ terminal: true, code: BandwidthRtcErrorCode.CONNECTION_CLOSED });
      expect(unavailable.mock.invocationCallOrder[0]).toBeLessThan(onError.mock.invocationCallOrder[0]);
      expect(mockGateway.clients).toHaveLength(1);
    });

    test("R-98 no ready callback for a session the app has already left before the gateway's ready", async () => {
      brtc.disconnect();
      onReady.mockClear();
      const connecting = brtc.connect({ endpointToken: "t" });
      connecting.catch(() => undefined);
      const first = lastClient();
      first.open();
      await flush();
      brtc.disconnect();
      first.emit("ready", {});
      await flush();
      expect(onReady).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    });

    test("R-79 disconnect() then connect() from inside onStreamUnavailable at a terminal close: no terminal error for the old session, and the new one connects", async () => {
      let reconnecting: Promise<{ value?: any; error?: any }> | undefined;
      unavailable.mockImplementation(() => {
        brtc.disconnect();
        reconnecting = settled(brtc.connect({ endpointToken: "t" }));
      });

      lastClient().drop(4409);
      const next = lastClient();
      next.open();
      await flush();
      next.emit("ready", {});
      await flush();

      expect(onError).not.toHaveBeenCalled();
      expect(unavailable).toHaveBeenCalledTimes(1);
      expect(await reconnecting).toEqual({ value: undefined });
      expect((brtc as any).signaling.ws).toBe(next);
    });

    test("R-79 disconnect() from inside onStreamUnavailable at a terminal close: no further stream callbacks and no terminal error", async () => {
      brtc.disconnect();
      available.mockClear();
      mockGateway.subscribeTracks = [
        { streamId: "call-1", trackId: "a-1", mid: "1" },
        { streamId: "call-2", trackId: "b-1", mid: "2" },
      ];
      await connect();
      unavailable.mockImplementation(() => brtc.disconnect());

      lastClient().drop(4409);
      await jest.advanceTimersByTimeAsync(W);

      expect(unavailable).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
      expect(mockGateway.clients).toHaveLength(2);
    });

    test("R-06 connect() from inside onStreamUnavailable at a terminal close starts a new session that the old one's teardown leaves alone", async () => {
      let reconnecting: Promise<{ value?: any; error?: any }> | undefined;
      unavailable.mockImplementation(() => {
        reconnecting = settled(brtc.connect({ endpointToken: "t" }));
      });
      lastClient().drop(4409);
      expect(mockGateway.clients).toHaveLength(2);
      const next = lastClient();
      expect((brtc as any).signaling.ws).toBe(next);

      next.open();
      await flush();
      next.emit("ready", {});
      await flush();

      expect(await reconnecting).toEqual({ value: undefined });
      expect((brtc as any).signaling.ws).toBe(next);
      expect(methods(next)).toContain("setMediaPreferences");
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0][0]).toMatchObject({ terminal: true, code: BandwidthRtcErrorCode.CONNECTION_CLOSED });
      expect(onReady).toHaveBeenCalledTimes(2);
    });

    test("R-96 every error given to the app says whether the session ended", async () => {
      await publishLocal("local-1");
      mockGateway.failOfferSdp = true;
      await loseAndRecover();
      mockGateway.failOfferSdp = false;
      lastClient().drop(4409);

      expect(onError.mock.calls.map(([error]) => [error.terminal, error.code])).toEqual([
        [false, BandwidthRtcErrorCode.REPUBLISH_FAILED],
        [true, BandwidthRtcErrorCode.CONNECTION_CLOSED],
      ]);
      expect(onError.mock.calls.every(([error]) => error instanceof Error)).toBe(true);
    });
  });

  describe("repeated gateway messages and offers after the app's own hang-up", () => {
    const subscribeAnswers = () => lastClient().calls.filter((call: any) => call.method === "answerSdp" && call.params.peerType === "subscribe");

    test("R-113 the app's ready fires once, at the gateway's ready: not when setMediaPreferences is answered, not when connect() returns", async () => {
      brtc.disconnect();
      onReady.mockClear();
      let connected = false;
      const connecting = brtc.connect({ endpointToken: "t" }).then(() => (connected = true));
      const socket = lastClient();
      socket.open();
      await flush();
      expect(methods(socket)).toContain("answerSdp");
      expect(onReady).not.toHaveBeenCalled();
      expect(connected).toBe(false);

      socket.emit("ready", { endpointId: "e-1", deviceId: "d-1" });
      await connecting;
      expect(onReady).toHaveBeenCalledTimes(1);
      expect(onReady).toHaveBeenCalledWith({ endpointId: "e-1", deviceId: "d-1" });
      await loseAndRecover();
      expect(onReady).toHaveBeenCalledTimes(1);
    });

    test("R-108 a second gateway ready on the same session does not call the app's ready again", async () => {
      expect(onReady).toHaveBeenCalledTimes(1);
      lastClient().emit("ready", {});
      await flush();
      lastClient().emit("ready", {});
      await flush();

      expect(onReady).toHaveBeenCalledTimes(1);
      expect([available, unavailable, recovered, onError].map((m) => m.mock.calls.length)).toEqual([1, 0, 0, 0]);
      // A new session is a new ready
      brtc.disconnect();
      await connect();
      expect(onReady).toHaveBeenCalledTimes(2);
    });

    test("R-109 the gateway's hangup notification, once or twice, changes nothing", async () => {
      const socket = lastClient();
      const sent = socket.calls.length;
      socket.emit("hangup", { status: "hangup", message: "call ended" });
      socket.emit("hangup", { status: "hangup", message: "call ended" });
      await flush();

      expect([available, unavailable, recovered, onError].map((m) => m.mock.calls.length)).toEqual([1, 0, 0, 0]);
      expect(socket.calls).toHaveLength(sent);
      expect((brtc as any).remoteStreams.holdsStream("call-1")).toBe(true);
    });

    test("R-110 (a) after the app's hangupConnection() for call 1, an offer for call 2 is applied, answered and presented", async () => {
      await expect(brtc.hangupConnection("call-1", EndpointType.CALL_ID)).resolves.toEqual({ result: "hungup" });
      const answers = subscribeAnswers().length;

      await reoffer([{ streamId: "call-2", trackId: "t-2", mid: "2" }], { "t-2": { from: "+15550002222", fromType: "call", autoAccepted: true } });

      expect(subscribeAnswers()).toHaveLength(answers + 1);
      expect(available.mock.calls.map(([event]) => [event.mediaStream.id, event.from])).toEqual([
        ["call-1", undefined],
        ["call-2", "+15550002222"],
      ]);
    });

    test("R-110 (b) an offer that still carries the stream the app just hung up, before its streamUnavailable, is answered; that stream is not presented again, and a new call in it is", async () => {
      await brtc.hangupConnection("call-1", EndpointType.CALL_ID);
      const answers = subscribeAnswers().length;

      // (a) only the ended call's stream, before its streamUnavailable
      await reoffer([{ streamId: "call-1", trackId: "track-old", mid: "1", reuse: true }]);
      expect(subscribeAnswers()).toHaveLength(answers + 1);
      expect(available).toHaveBeenCalledTimes(1);

      // (b) the ended call's stream and a new call
      await reoffer(
        [
          { streamId: "call-1", trackId: "track-old", mid: "1", reuse: true },
          { streamId: "call-2", trackId: "t-2", mid: "2" },
        ],
        { "t-2": { from: "+15550002222" } },
      );
      expect(subscribeAnswers()).toHaveLength(answers + 2);
      expect(available.mock.calls.map(([event]) => event.mediaStream.id)).toEqual(["call-1", "call-2"]);
      expect([unavailable, onError].map((m) => m.mock.calls.length)).toEqual([0, 0]);
    });

    test("R-110 (c) a stream id offered again after its streamUnavailable is new again: it is shown", async () => {
      await brtc.hangupConnection("call-1", EndpointType.CALL_ID);
      currentPeers()[1].endCall("call-1");
      expect(unavailable).toHaveBeenCalledTimes(1);

      await reoffer([{ streamId: "call-1", trackId: "track-again", mid: "3" }], { "track-again": { from: "+15550001111" } });

      expect(available.mock.calls.map(([event]) => [event.mediaStream.id, event.from])).toEqual([
        ["call-1", undefined],
        ["call-1", "+15550001111"],
      ]);
    });

    test("R-118 hangupConnection() while the app holds no call stream changes nothing it sees; a call offered at that moment is announced with its details", async () => {
      brtc.disconnect();
      available.mockClear();
      mockGateway.subscribeTracks = [];
      await connect();
      const counts = () => [available, unavailable, recovered, onError].map((m) => m.mock.calls.length);

      const hangup = brtc.hangupConnection("+15550002222", EndpointType.PHONE_NUMBER);
      await reoffer([{ streamId: "call-2", trackId: "t-2", mid: "1" }], { "t-2": { from: "+15550002222", fromType: "call", autoAccepted: true } });
      await expect(hangup).resolves.toEqual({ result: "hungup" });

      expect(counts()).toEqual([1, 0, 0, 0]);
      expect(available.mock.calls[0][0]).toMatchObject({ from: "+15550002222", fromType: "call", autoAccepted: true });
      expect(available.mock.calls[0][0].mediaStream.id).toBe("call-2");
    });

    test("R-104 a call whose trackMetadata entry has no autoAccepted field reaches the app with autoAccepted false", async () => {
      await reoffer([{ streamId: "call-2", trackId: "t-2", mid: "2" }], { "t-2": { from: "+15550002222", fromType: "call" } });

      expect(available).toHaveBeenCalledTimes(2);
      expect(available.mock.calls[1][0]).toMatchObject({ from: "+15550002222", fromType: "call" });
      expect(available.mock.calls[1][0].autoAccepted).toBe(false);
    });

    test("R-104 an autoAccepted field the gateway sends is passed through as it is", async () => {
      await reoffer([{ streamId: "call-2", trackId: "t-2", mid: "2" }], { "t-2": { from: "+15550002222", autoAccepted: true } });
      await reoffer([{ streamId: "call-3", trackId: "t-3", mid: "3" }], { "t-3": { from: "+15550003333", autoAccepted: false } });

      expect(available.mock.calls.slice(1).map(([event]) => event.autoAccepted)).toEqual([true, false]);
    });
  });

  describe("re-offers on the same connection (gateway ICE restart)", () => {
    // The SDK never starts an ICE restart itself. The gateway may, with a re-offer on the existing
    // subscribing connection; the browser keeps the receiver's track, so nothing changes for the app.
    test("a gateway ICE restart on the subscribing connection changes nothing the application holds", async () => {
      const appStream = appStreamOf();
      const track = appStream.getTracks()[0];
      const [, subscribing] = currentPeers();

      await reoffer([]);

      expect(currentPeers()[1]).toBe(subscribing);
      expect(appStream.getTracks()).toEqual([track]);
      expect([available, unavailable, recovered].map((m) => m.mock.calls.length)).toEqual([1, 0, 0]);
    });

    test("a re-offer that delivers a new track for a held stream goes through the same rewire", async () => {
      const appStream = appStreamOf();

      await reoffer([{ streamId: "call-1", trackId: "track-restarted", mid: "1" }]);

      expect(available).toHaveBeenCalledTimes(1);
      expect(appStream.getTracks().map((t: any) => t.id)).toEqual(["track-restarted"]);
      expect(recovered).toHaveBeenCalledTimes(1);
      expect(recovered).toHaveBeenCalledWith({ streamId: "call-1", mediaStream: appStream, trackIds: { "track-old": "track-restarted" } });
    });

    test("a recovered stream whose new track keeps the old id is rewired, not emptied", async () => {
      const appStream = appStreamOf();
      mockGateway.subscribeTracks = [{ streamId: "call-1", trackId: "track-old", mid: "1" }];

      await loseAndRecover();

      expect(appStream.getTracks()).toHaveLength(1);
      expect(appStream.getTracks()[0].readyState).toBe("live");
      expect(recovered).toHaveBeenCalledWith({ streamId: "call-1", mediaStream: appStream, trackIds: { "track-old": "track-old" } });
    });
  });

  test("R-95 heartbeatTimeoutMs is honoured when configured", async () => {
    brtc.disconnect();
    await connect({ heartbeatTimeoutMs: 4000 });
    const [publishing] = currentPeers();
    const channel = { label: "__heartbeat__", readyState: "open", send: jest.fn(), onmessage: undefined as any };
    publishing.ondatachannel({ channel });
    channel.onmessage({ data: "PING" });

    await jest.advanceTimersByTimeAsync(3999);
    const before = mockGateway.clients.length;
    await jest.advanceTimersByTimeAsync(1);

    expect(mockGateway.clients.length).toBe(before + 1);
    expect(recoverParam(lastClient())).toBe("1");
  });

  test("the default export exposes onError, onStreamRecovered, onReconnecting and onReconnected", () => {
    const wrapper = new WrapperBandwidthRtc();
    const delegate = (wrapper as any).delegate;
    const errorHandler = jest.fn();
    const recoveredHandler = jest.fn();
    const reconnectingHandler = jest.fn();
    const reconnectedHandler = jest.fn();

    wrapper.onError(errorHandler);
    wrapper.onStreamRecovered(recoveredHandler);
    wrapper.onReconnecting(reconnectingHandler);
    wrapper.onReconnected(reconnectedHandler);

    expect(delegate.errorHandler).toBe(errorHandler);
    expect(delegate.streamRecoveredHandler).toBe(recoveredHandler);
    expect(delegate.reconnectingHandler).toBe(reconnectingHandler);
    expect(delegate.reconnectedHandler).toBe(reconnectedHandler);
  });
});
