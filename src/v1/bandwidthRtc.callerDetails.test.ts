// Caller details (from, fromType, autoAccepted, tags) on onStreamAvailable, against a stand-in
// RTCPeerConnection that behaves like Chrome on the points that matter here: one transceiver per
// m-section mid, whose receiver track is created once, with the id the first offer's a=msid gives
// it, and kept when a later offer reuses that m-section for another call. ontrack fires again for
// the new call, with the new stream but the old track object and id. The gateway keys a call's
// details by the id of the track it offers, which the reused receiver's track no longer has.
// Test names start with a scenario id (R-nn), so the same scenario can be found across the SDKs' tests.
import { BandwidthRtc } from "./bandwidthRtc";
import { offeredTracksByMid } from "./offeredTracks";

jest.mock("./signaling", () => {
  return jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    connect: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn(),
    answerSdp: jest.fn().mockResolvedValue(undefined),
    // Read by BandwidthRtc's session recovery: one socket, never recovering here
    setRecoverSessionParams: jest.fn(),
    socketId: 1,
    isRecovering: false,
    isRebuilding: false,
  }));
});

jest.mock("./diagnostics", () => ({
  DiagnosticsBatcher: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    flushDiagnostics: jest.fn(),
  })),
}));

type Section = { mid: string; direction: string; streamId?: string; trackId?: string };

// An SDP offer with one audio m-section per entry, as the gateway writes them
const offer = (sections: Section[]) =>
  [
    "v=0",
    "o=- 1 1 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    ...sections.flatMap((section) => [
      "m=audio 9 UDP/TLS/RTP/SAVPF 111",
      "c=IN IP4 0.0.0.0",
      `a=mid:${section.mid}`,
      `a=${section.direction}`,
      ...(section.streamId ? [`a=msid:${section.streamId} ${section.trackId}`] : []),
      "a=rtpmap:111 opus/48000/2",
    ]),
    "",
  ].join("\r\n");

const parseSections = (sdp: string): Section[] =>
  sdp
    .split(/\r\n(?=m=)/)
    .slice(1)
    .map((block) => {
      const mid = /a=mid:(\S+)/.exec(block)![1];
      const direction = /a=(sendonly|sendrecv|recvonly|inactive)/.exec(block)![1];
      const msid = /a=msid:(\S+) (\S+)/.exec(block);
      return { mid, direction, streamId: msid?.[1], trackId: msid?.[2] };
    });

class FakeStream {
  onremovetrack?: (event: any) => void;
  constructor(
    public id: string,
    private tracks: any[],
  ) {}
  getTracks() {
    return [...this.tracks];
  }
}

class FakePeerConnection {
  connectionState = "connected";
  ontrack?: (event: any) => void;
  private receivers = new Map<string, { track: any; streamId?: string }>();
  async setRemoteDescription({ sdp }: { sdp: string }) {
    for (const section of parseSections(sdp)) {
      let receiver = this.receivers.get(section.mid);
      if (!receiver) {
        receiver = { track: { id: section.trackId ?? `receiver-${section.mid}`, kind: "audio" } };
        this.receivers.set(section.mid, receiver);
      }
      const receiving = section.direction === "sendonly" || section.direction === "sendrecv";
      if (receiving && section.streamId && section.streamId !== receiver.streamId) {
        receiver.streamId = section.streamId;
        const stream = new FakeStream(section.streamId, [receiver.track]);
        this.ontrack?.({ track: receiver.track, streams: [stream], transceiver: { mid: section.mid }, receiver });
      }
    }
  }
  async createAnswer() {
    return { type: "answer", sdp: "v=0" };
  }
  async setLocalDescription() {}
  async getStats() {
    return new Map();
  }
  getTransceivers() {
    return [];
  }
  close() {}
}
(global as any).RTCPeerConnection = FakePeerConnection;

describe("caller details on onStreamAvailable", () => {
  let brtc: BandwidthRtc;
  let available: jest.Mock;
  let revision: number;

  const subscribeOffer = (sections: Section[], trackMetadata?: object, streamMetadata?: object) =>
    (brtc as any).handleSubscribeSdpOffer({ sdpOffer: offer(sections), sdpRevision: ++revision, trackMetadata, streamMetadata });
  const details = () => available.mock.calls.map(([event]) => [event.mediaStream.id, event.from, event.fromType, event.autoAccepted, event.tags]);
  // Details still waiting for their call: [by track id, by stream id]
  const pendingDetails = () => [(brtc as any).subscribeTrackMetadata.size, (brtc as any).subscribeStreamMetadata?.size ?? 0];

  beforeEach(async () => {
    jest.useFakeTimers();
    revision = 0;
    brtc = new BandwidthRtc();
    available = jest.fn();
    brtc.onStreamAvailable(available);
    await brtc.init({ publishSdpOffer: { sdpOffer: offer([]) }, subscribeSdpOffer: { sdpOffer: offer([]) } } as any);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test("R-39 a call on its own new receiver gets the details its offer carries", async () => {
    await subscribeOffer([{ mid: "0", direction: "sendonly", streamId: "call-1", trackId: "e-c1-audio" }], {
      "e-c1-audio": { from: "+15550001111", fromType: "call", autoAccepted: true, tags: "t1" },
    });

    expect(details()).toEqual([["call-1", "+15550001111", "call", true, "t1"]]);
    expect(pendingDetails()).toEqual([0, 0]);
  });

  test("R-39 a call delivered on the previous call's reused receiver gets its own details, not none", async () => {
    await subscribeOffer([{ mid: "0", direction: "sendonly", streamId: "call-1", trackId: "e-c1-audio" }], {
      "e-c1-audio": { from: "+15550001111", fromType: "call", autoAccepted: true },
    });
    // Call 1 ends: its m-section goes inactive
    await subscribeOffer([{ mid: "0", direction: "inactive" }]);
    // Call 2 on the same m-section: the receiver keeps call 1's track and its id
    await subscribeOffer([{ mid: "0", direction: "sendonly", streamId: "call-2", trackId: "e-c2-audio" }], {
      "e-c2-audio": { from: "+15550002222", fromType: "call", autoAccepted: false, tags: "t2" },
    });

    expect(available.mock.calls[1][0].mediaStream.getTracks()[0].id).toBe("e-c1-audio");
    expect(details()).toEqual([
      ["call-1", "+15550001111", "call", true, undefined],
      ["call-2", "+15550002222", "call", false, "t2"],
    ]);
    expect(pendingDetails()).toEqual([0, 0]);
  });

  test("R-99 two calls offered at once, each on an earlier call's reused receiver: each gets its own details, none missing or swapped", async () => {
    await subscribeOffer(
      [
        { mid: "0", direction: "sendonly", streamId: "call-1", trackId: "e-c1-audio" },
        { mid: "1", direction: "sendonly", streamId: "call-2", trackId: "e-c2-audio" },
      ],
      { "e-c1-audio": { from: "+15550001111" }, "e-c2-audio": { from: "+15550002222" } },
    );
    await subscribeOffer([
      { mid: "0", direction: "inactive" },
      { mid: "1", direction: "inactive" },
    ]);
    // Calls 3 and 4 at once, on the m-sections of calls 1 and 2, listed in the other order
    await subscribeOffer(
      [
        { mid: "0", direction: "sendonly", streamId: "call-3", trackId: "e-c3-audio" },
        { mid: "1", direction: "sendonly", streamId: "call-4", trackId: "e-c4-audio" },
      ],
      {
        "e-c4-audio": { from: "+15550004444", fromType: "endpoint", autoAccepted: false, tags: "t4" },
        "e-c3-audio": { from: "+15550003333", fromType: "call", autoAccepted: true, tags: "t3" },
      },
    );

    expect(details().slice(2)).toEqual([
      ["call-3", "+15550003333", "call", true, "t3"],
      ["call-4", "+15550004444", "endpoint", false, "t4"],
    ]);
    expect(pendingDetails()).toEqual([0, 0]);
  });

  test("R-112 (a) the details in both trackMetadata and streamMetadata: one onStreamAvailable with them, nothing left pending", async () => {
    const meta = { from: "+15550002222", fromType: "call", autoAccepted: false, tags: "t2" };
    await subscribeOffer([{ mid: "0", direction: "sendonly", streamId: "call-1", trackId: "e-c1-audio" }], { "e-c1-audio": { from: "+15550001111" } });
    await subscribeOffer([{ mid: "0", direction: "inactive" }]);
    await subscribeOffer([{ mid: "0", direction: "sendonly", streamId: "call-2", trackId: "e-c2-audio" }], { "e-c2-audio": meta }, { "call-2": meta });

    expect(details()).toEqual([
      ["call-1", "+15550001111", undefined, false, undefined],
      ["call-2", "+15550002222", "call", false, "t2"],
    ]);
    expect(pendingDetails()).toEqual([0, 0]);
  });

  test("R-112 (b) the two entries differ: streamMetadata wins, and both are used up", async () => {
    await subscribeOffer(
      [{ mid: "0", direction: "sendonly", streamId: "call-1", trackId: "e-c1-audio" }],
      { "e-c1-audio": { from: "+15550000000", autoAccepted: true } },
      { "call-1": { from: "+15550001111", fromType: "call", autoAccepted: false } },
    );

    expect(details()).toEqual([["call-1", "+15550001111", "call", false, undefined]]);
    expect(pendingDetails()).toEqual([0, 0]);
  });

  test("R-112 (c) no streamMetadata (a gateway that does not send it), on a reused receiver: the details come through the offer's SDP, as R-39", async () => {
    await subscribeOffer([{ mid: "0", direction: "sendonly", streamId: "call-1", trackId: "e-c1-audio" }], { "e-c1-audio": { from: "+15550001111" } });
    await subscribeOffer([{ mid: "0", direction: "inactive" }]);
    await subscribeOffer([{ mid: "0", direction: "sendonly", streamId: "call-2", trackId: "e-c2-audio" }], {
      "e-c2-audio": { from: "+15550002222", fromType: "call", tags: "t2" },
    });

    expect(available.mock.calls[1][0].mediaStream.getTracks()[0].id).toBe("e-c1-audio");
    expect(details()[1]).toEqual(["call-2", "+15550002222", "call", false, "t2"]);
    expect(pendingDetails()).toEqual([0, 0]);
  });

  test("R-112 (d) the subscribe offer inside a setMediaPreferences answer carries the details: a call waiting at the first connect gets them", async () => {
    const waiting = new BandwidthRtc();
    const announced = jest.fn();
    waiting.onStreamAvailable(announced);
    await waiting.init({
      publishSdpOffer: { sdpOffer: offer([]) },
      subscribeSdpOffer: {
        sdpOffer: offer([
          { mid: "0", direction: "sendonly", streamId: "call-1", trackId: "e-c1-audio" },
          { mid: "1", direction: "sendonly", streamId: "call-2", trackId: "e-c2-audio" },
        ]),
        trackMetadata: { "e-c1-audio": { from: "+15550001111", fromType: "call" } },
        streamMetadata: { "call-2": { from: "+15550002222", fromType: "endpoint", autoAccepted: false } },
      },
    } as any);

    expect(announced.mock.calls.map(([event]) => [event.mediaStream.id, event.from, event.fromType, event.autoAccepted])).toEqual([
      ["call-1", "+15550001111", "call", false],
      ["call-2", "+15550002222", "endpoint", false],
    ]);
    expect([(waiting as any).subscribeTrackMetadata.size, (waiting as any).subscribeStreamMetadata.size]).toEqual([0, 0]);
  });

  test("R-112 R-37 a stale trackMetadata entry under the reused receiver's old track id does not win over the new call's own entries", async () => {
    await subscribeOffer([{ mid: "0", direction: "sendonly", streamId: "call-1", trackId: "e-c1-audio" }], { "e-c1-audio": { from: "+15550001111" } });
    // Call 1's offer replayed: its details arrive again, but no ontrack fires for a stream already held
    await subscribeOffer([{ mid: "0", direction: "sendonly", streamId: "call-1", trackId: "e-c1-audio" }], { "e-c1-audio": { from: "+15550001111" } });
    await subscribeOffer([{ mid: "0", direction: "inactive" }]);
    // Call 2 on the reused receiver, whose track still has call 1's id
    await subscribeOffer([{ mid: "0", direction: "sendonly", streamId: "call-2", trackId: "e-c2-audio" }], {
      "e-c2-audio": { from: "+15550002222", fromType: "call" },
    });

    expect(details()).toEqual([
      ["call-1", "+15550001111", undefined, false, undefined],
      ["call-2", "+15550002222", "call", false, undefined],
    ]);
  });
});

describe("offeredTracksByMid", () => {
  test("reads each m-section's a=msid by its a=mid, with CRLF or LF line ends, and skips sections without one", () => {
    const sdp = [
      "v=0",
      "m=audio 9 RTP/AVP 0",
      "a=mid:0",
      "a=msid:call-1 t-1",
      "m=audio 9 RTP/AVP 0",
      "a=mid:1",
      "a=inactive",
      "m=application 9 DTLS/SCTP 5000",
      "a=mid:2",
      "",
    ];

    for (const ending of ["\r\n", "\n"]) {
      expect([...offeredTracksByMid(sdp.join(ending))]).toEqual([["0", { streamId: "call-1", trackId: "t-1" }]]);
    }
    expect(offeredTracksByMid(undefined).size).toBe(0);
  });
});
