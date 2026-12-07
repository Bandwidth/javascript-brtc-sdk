import { RecoverSessionParams } from "./types";

/** A remote stream the application holds, and what currently feeds it. */
interface RemoteStreamEntry {
  /** The object handed to the application on onStreamAvailable. Never replaced while the stream lives. */
  appStream: MediaStream;
  /** The browser's stream on the current subscribing peer connection, which delivers the tracks. */
  source: MediaStream;
  /** mid of the stream's m-section on the current subscribing peer connection */
  mid?: string;
  /** Set when the subscribing connection is rebuilt; cleared when the new connection delivers the stream */
  awaitingRebuild: boolean;
  /** Tracks swapped since the last report: old remote track id to new */
  swappedTrackIds: { [oldTrackId: string]: string };
}

/** A stream whose tracks were swapped, for onStreamRecovered. */
export interface RewiredStream {
  appStream: MediaStream;
  trackIds: { [oldTrackId: string]: string };
}

/**
 * The remote stream facade: the one owner of "stream id to the stream the application holds".
 *
 * The stream handed to the application is stable for the life of the call. When the media behind
 * it moves (a recovery rebuilds the subscribing peer connection, or a renegotiation on the same
 * connection delivers a new track for a stream the application already holds), rewire() swaps
 * the new track into that same object. The application never gets a second onStreamAvailable for
 * it, and its stream id (the gateway's msid) does not change.
 *
 * The object is the browser's stream from the peer connection that first delivered it, so its id
 * is the msid; a MediaStream created by the SDK would get a random id. Tracks inside it are not
 * stable: a swap replaces them with new track objects with new ids.
 */
export class RemoteStreams {
  private streams: Map<string, RemoteStreamEntry> = new Map();

  /**
   * A remote track arrived (ontrack). A stream the application does not hold yet is registered and
   * reported as new; for one it holds, the track is rewired into the stream it already has.
   */
  present(source: MediaStream, track: MediaStreamTrack, mid?: string | null): { appStream: MediaStream; isNew: boolean } {
    const entry = this.streams.get(source.id);
    if (!entry) {
      this.streams.set(source.id, { appStream: source, source, mid: mid ?? undefined, awaitingRebuild: false, swappedTrackIds: {} });
      return { appStream: source, isNew: true };
    }
    this.rewire(entry, source, track, mid);
    return { appStream: entry.appStream, isNew: false };
  }

  /**
   * The one rewire entry point: the stream's media now comes from source and track.
   *
   * The new track goes in before the old one comes out, so the stream is never empty. Firefox ends
   * an <audio> element whose stream is emptied, even for a removeTrack/addTrack pair in one task,
   * and it does not resume. The one exception is a new track with the same id as the old one:
   * Chrome takes the remote track id from the offer's msid, so a re-offered msid gives the same id,
   * and Chrome's addTrack ignores a track whose id the stream already holds. That case can only
   * be done as remove then add, in one task, which Chrome plays through. Firefox generates its own
   * remote track ids, so it never takes that path.
   */
  private rewire(entry: RemoteStreamEntry, source: MediaStream, track: MediaStreamTrack, mid?: string | null) {
    entry.source = source;
    entry.mid = mid ?? entry.mid;
    entry.awaitingRebuild = false;
    const appStream = entry.appStream;
    if (appStream.getTracks().includes(track)) {
      return;
    }
    const sameId = appStream.getTracks().find((t) => t.id === track.id);
    const oldTrack = sameId ?? appStream.getTracks().find((t) => t.kind === track.kind);
    if (sameId) {
      appStream.removeTrack(sameId);
      appStream.addTrack(track);
    } else {
      appStream.addTrack(track);
      if (oldTrack) {
        appStream.removeTrack(oldTrack);
      }
    }
    if (oldTrack) {
      // Report from the track the application last heard about: a second swap before the report
      // (a later attempt of the same recovery) extends the first one rather than adding a link
      const firstId = Object.keys(entry.swappedTrackIds).find((id) => entry.swappedTrackIds[id] === oldTrack.id) ?? oldTrack.id;
      entry.swappedTrackIds[firstId] = track.id;
    }
  }

  /**
   * The browser removed the last track of source (the call ended). Returns the stream the
   * application holds, now forgotten, or undefined when source no longer feeds any held stream (a
   * late event from a replaced peer connection).
   */
  ended(source: MediaStream, removedTrack: MediaStreamTrack): MediaStream | undefined {
    const entry = this.streams.get(source.id);
    if (!entry || entry.source !== source) {
      return undefined;
    }
    this.streams.delete(source.id);
    if (entry.appStream !== source) {
      entry.appStream.removeTrack(removedTrack);
    }
    return entry.appStream;
  }

  /** The subscribing connection is about to be rebuilt: every held stream must be delivered again. */
  beginRebuild() {
    this.streams.forEach((entry) => (entry.awaitingRebuild = true));
  }

  /**
   * The rebuilt connection has applied its first offer. Streams it did not deliver ended during the
   * outage and are forgotten; those it did are reported with their swapped track ids.
   */
  completeRebuild(): { rewired: RewiredStream[]; lost: MediaStream[] } {
    const lost: MediaStream[] = [];
    for (const [streamId, entry] of [...this.streams]) {
      if (entry.awaitingRebuild) {
        this.streams.delete(streamId);
        lost.push(entry.appStream);
      }
    }
    return { rewired: this.takeRewired(), lost };
  }

  /** Streams whose tracks were swapped since the last call, each reported once. */
  takeRewired(): RewiredStream[] {
    const rewired: RewiredStream[] = [];
    this.streams.forEach((entry) => {
      if (Object.keys(entry.swappedTrackIds).length > 0) {
        rewired.push({ appStream: entry.appStream, trackIds: entry.swappedTrackIds });
        entry.swappedTrackIds = {};
      }
    });
    return rewired;
  }

  /** Every held stream, forgotten: the session's calls are gone. */
  endAll(): MediaStream[] {
    const all = [...this.streams.values()].map((entry) => entry.appStream);
    this.streams.clear();
    return all;
  }

  clear() {
    this.streams.clear();
  }

  /** Forgets one stream, without reporting it: the application was never shown it. */
  forget(streamId: string) {
    this.streams.delete(streamId);
  }

  /** True when the application holds the stream with this id. */
  holdsStream(streamId: string): boolean {
    return this.streams.has(streamId);
  }

  /** True when a stream the application holds contains track. */
  holdsTrack(track: MediaStreamTrack | null): boolean {
    if (!track) {
      return false;
    }
    return [...this.streams.values()].some((entry) => entry.appStream.getTracks().includes(track));
  }

  /**
   * The held streams as recoverSession presents them to the gateway. Each carries its mid; a
   * stream whose m-section mid is not known is not presented.
   */
  subscribeStreams(): RecoverSessionParams["subscribeStreams"] {
    return [...this.streams].filter(([, entry]) => entry.mid).map(([streamId, entry]) => ({ streamId, mid: entry.mid! }));
  }
}
