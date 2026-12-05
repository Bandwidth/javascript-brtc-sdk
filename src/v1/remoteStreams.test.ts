import { RemoteStreams } from "./remoteStreams";

// Behaves like a browser MediaStream where it matters to the facade: like Chrome, addTrack ignores a
// track whose id the stream already holds. Records the track count after every change, so a test can
// prove the stream was never empty, which ends a Firefox <audio> element for good.
class FakeStream {
  sizes: number[] = [];
  private tracks: any[];
  constructor(
    public id: string,
    tracks: any[] = [],
  ) {
    this.tracks = [...tracks];
  }
  getTracks() {
    return [...this.tracks];
  }
  addTrack(track: any) {
    if (!this.tracks.some((t) => t.id === track.id)) {
      this.tracks.push(track);
    }
    this.sizes.push(this.tracks.length);
  }
  removeTrack(track: any) {
    this.tracks = this.tracks.filter((t) => t !== track);
    this.sizes.push(this.tracks.length);
  }
}

const stream = (id: string, tracks: any[] = []): any => new FakeStream(id, tracks);
const track = (id: string, kind = "audio") => ({ id, kind }) as any;

describe("RemoteStreams facade", () => {
  let streams: RemoteStreams;
  let firstTrack: any;
  let appStream: any;

  beforeEach(() => {
    streams = new RemoteStreams();
    firstTrack = track("t-1");
    appStream = stream("call-1", [firstTrack]);
    expect(streams.present(appStream, firstTrack, "1")).toEqual({ appStream, isNew: true });
  });

  test("hands the application the first stream, keyed on the stream id", () => {
    expect(streams.subscribeStreams()).toEqual([{ streamId: "call-1", mid: "1" }]);
  });

  test("a repeated track for a held stream creates nothing new", () => {
    expect(streams.present(appStream, firstTrack, "1")).toEqual({ appStream, isNew: false });
    expect(appStream.getTracks()).toEqual([firstTrack]);
    expect(streams.takeRewired()).toEqual([]);
  });

  test("rewires a new track into the same object, adding it before removing the old one", () => {
    const newTrack = track("t-2");
    const source = stream("call-1", [newTrack]);

    expect(streams.present(source, newTrack, "3")).toEqual({ appStream, isNew: false });

    expect(appStream.getTracks()).toEqual([newTrack]);
    expect(appStream.sizes).toEqual([2, 1]);
    expect(streams.takeRewired()).toEqual([{ appStream, trackIds: { "t-1": "t-2" } }]);
    expect(streams.takeRewired()).toEqual([]);
    expect(streams.subscribeStreams()).toEqual([{ streamId: "call-1", mid: "3" }]);
  });

  test("rewires a new track with the old track's id by removing then adding", () => {
    const sameId = track("t-1");

    streams.present(stream("call-1", [sameId]), sameId, "1");

    expect(appStream.getTracks()).toEqual([sameId]);
    expect(streams.takeRewired()).toEqual([{ appStream, trackIds: { "t-1": "t-1" } }]);
  });

  test("a rebuild reports the streams delivered again and forgets the others", () => {
    const otherTrack = track("t-9");
    const other = stream("call-2", [otherTrack]);
    streams.present(other, otherTrack, "2");

    streams.beginRebuild();
    const newTrack = track("t-2");
    streams.present(stream("call-1", [newTrack]), newTrack, "1");
    const { rewired, lost } = streams.completeRebuild();

    expect(rewired).toEqual([{ appStream, trackIds: { "t-1": "t-2" } }]);
    expect(lost).toEqual([other]);
    expect(streams.subscribeStreams().map((s) => s.streamId)).toEqual(["call-1"]);
  });

  test("ignores the end of a stream from a replaced connection", () => {
    const newTrack = track("t-2");
    const newSource = stream("call-1", [newTrack]);
    streams.present(newSource, newTrack, "1");

    expect(streams.ended(appStream, firstTrack)).toBeUndefined();
    expect(streams.ended(newSource as any, newTrack)).toBe(appStream);
    expect(appStream.getTracks()).toEqual([]);
    expect(streams.subscribeStreams()).toEqual([]);
  });

  test("endAll hands back every held stream once", () => {
    expect(streams.endAll()).toEqual([appStream]);
    expect(streams.endAll()).toEqual([]);
  });
});
