if (globalThis.window) {
  require("webrtc-adapter");
}
import { Mutex } from "async-mutex";

import AudioLevelDetector from "../audioLevelDetector";
import logger, { LogLevel } from "../logging";
import {
  AudioLevel,
  AudioLevelChangeHandler,
  BandwidthRtcError,
  BandwidthRtcErrorCode,
  DtmfSentHandler,
  EndpointType,
  HangupResult,
  MediaType,
  OutboundConnectionResult,
  RtcAuthParams,
  RtcOptions,
  RtcStream,
} from "../types";
import { DiagnosticsBatcher } from "./diagnostics";
import { RecoveryCallbacks, CallbackBatch, callApp } from "./recoveryCallbacks";
import { RemoteStreams } from "./remoteStreams";
import Signaling from "./signaling";
import { OfferedTrack, offeredTracksByMid } from "./offeredTracks";
import {
  CallStatsSnapshot,
  CodecPreferences,
  ReadyMetadata,
  PublishedStream,
  PublishSdpAnswer,
  RecoverSessionParams,
  RecoverSessionResult,
  StreamMetadata,
  StreamRecoveredEvent,
  StreamPublishMetadata,
  CallDetailsByOffer,
  SubscribeSdpOffer,
  TrackMetadata,
  SetMediaPreferencesWebRtcResponse,
  SdpAnswer,
} from "./types";

const RTC_CONFIGURATION: RTCConfiguration = {
  iceServers: [],
  iceTransportPolicy: "all",
  bundlePolicy: "max-bundle",
  rtcpMuxPolicy: "require",
};

const HEARTBEAT_DATA_CHANNEL_LABEL = "__heartbeat__";
const DIAGNOSTICS_DATA_CHANNEL_LABEL = "__diagnostics__";

const PEER_CONNECTION_TYPE_PUBLISH = "publish";
const PEER_CONNECTION_TYPE_SUBSCRIBE = "subscribe";

const TRACK_KIND_AUDIO = "audio";
const TRACK_KIND_VIDEO = "video";
const TELEPHONE_EVENT_MIME_TYPE = "audio/telephone-event";
const TRACK_STATE_ENDED = "ended";

/** The message of the error an application action gets while the SDK is recovering the session. */
const RECOVERING_MESSAGE = "Not connected: recovering";

/** The message of the error a publish() still in progress gets when the application calls disconnect(). */
const PUBLISH_FAILED_DISCONNECTED_MESSAGE = "Publish failed: disconnect() was called while publishing";

/**
 * Where a publish() is, from its call until it settles:
 * - preparing: getting its media, waiting for the publish lock, creating its offer;
 * - notSent: the connection was lost before its offer was sent, so it is never sent;
 * - awaitingAnswer: its offer was handed to the socket, and its answer has not come;
 * - applyingAnswer: its answer came and is being applied;
 * - keptForRecovery: its offer was sent and its answer was lost with the connection, so it waits for
 *   the recovery and settles on those terms.
 */
type PublishStep = "preparing" | "notSent" | "awaitingAnswer" | "applyingAnswer" | "keptForRecovery";

/**
 * A publish() in progress: its step, and how the session ended while it was in progress, if it did.
 * The application's disconnect() counts only if the session had not already ended for good; an end
 * for good (with its terminal error) counts unless the application had disconnected first.
 */
type PublishInProgress = { step: PublishStep; sessionEnd?: { by: "disconnect" } | { by: "end"; error: Error } };

/**
 * The error an application action gets while the SDK is recovering the session: it fails at once and
 * is never sent. Not terminal: the session may come back, and the application calls again then.
 */
const recoveringError = () => new BandwidthRtcError(RECOVERING_MESSAGE);

/**
 * The socket a peer-connection build was started for is no longer the session's: the application
 * disconnected, or the connection was lost again. The build stops; nothing it made is kept.
 */
class PeerBuildAbandoned extends Error {}

/**
 * The SDK closed the peer connection a step was waiting on. Browsers never settle setRemoteDescription,
 * createAnswer, setLocalDescription or createOffer (Firefox: getStats too) that are in flight when
 * the connection is closed, so the SDK ends such a wait itself (see onPeer).
 */
class PeerClosed extends Error {}

const HEARTBEAT_PING = "PING";
const HEARTBEAT_PONG = "PONG";
const DATA_CHANNEL_STATE_OPEN = "open";

const CONNECTION_STATE_FAILED = "failed";
const CONNECTION_STATE_DISCONNECTED = "disconnected";
const CONNECTION_STATE_CONNECTED = "connected";
const CONNECTION_STATE_CLOSED = "closed";

/** How long to wait for the publish peer connection's ICE handshake before giving up. */
const PUBLISH_ICE_CONNECT_TIMEOUT_MS = 10_000;
const PUBLISH_ICE_CONNECT_POLL_INTERVAL_MS = 100;

// The gateway owns ICE restart and rejects client offers until the peer is connected again.
const RETRY_ICE_ON_FAILED = false;

/**
 * How long a peer may go without a gateway heartbeat PING before the connection counts as lost.
 * The gateway pings every 3 s and gives up on a silent device after 10 s; this mirrors that.
 */
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;

/** How often the call stats snapshot is written to the debug log while connected. */
const CALL_STATS_TRACE_INTERVAL_MS = 5 * 60 * 1000;

/**
 * How often the call stats snapshot is written to the debug log while a call stream is active. Runs
 * independently of the 5-minute trace, so both can log at the same moment.
 */
const IN_CALL_STATS_TRACE_INTERVAL_MS = 10 * 1000;
// Final in-call trace reason when the last call stream ends; the only one that uses the pre-renegotiation snapshot
const CALL_ENDED_REASON = "call ended";

export class BandwidthRtc {
  private options?: RtcOptions;

  private diagnosticsBatcher: DiagnosticsBatcher;
  private signaling: Signaling;

  private callStatsTraceTimer?: ReturnType<typeof setInterval>;
  // Previous traced snapshot; lets each trace carry bitrates computed over the trace interval
  private lastTracedCallStats?: CallStatsSnapshot;

  // Stream ids of the active calls; the in-call trace runs while this is non-empty
  private activeCallStreamIds: Set<string> = new Set();
  private inCallStatsTraceTimer?: ReturnType<typeof setInterval>;
  // Own baseline, separate from lastTracedCallStats, so each trace's bitrates span its own interval
  private lastInCallTracedStats?: CallStatsSnapshot;
  // Read just before a subscribe re-offer is applied: the offer that ends a call removes the track's inbound stats
  private preRenegotiationCallStats?: CallStatsSnapshot;

  // One peer connection for all published (outgoing) streams, one for all subscribed (incoming) streams
  private publishingPeerConnection?: RTCPeerConnection;
  private subscribingPeerConnection?: RTCPeerConnection;

  private publishHeartbeatDataChannel?: RTCDataChannel;
  private publishDiagnosticsDataChannel?: RTCDataChannel;
  private publishedDataChannels: Map<string, RTCDataChannel> = new Map();
  private subscribeHeartbeatDataChannel?: RTCDataChannel;
  private subscribeDiagnosticsDataChannel?: RTCDataChannel;
  private subscribedDataChannels: Map<string, RTCDataChannel> = new Map();

  // Prevents concurrent modification to RTCPeerConnection state (can cause race conditions)
  private publishMutex: Mutex = new Mutex();
  private subscribeMutex: Mutex = new Mutex();
  // One per peer connection a step has waited on: rejected when the SDK closes that connection
  private peerClosedSignals = new WeakMap<RTCPeerConnection, { closed: Promise<never>; close: () => void }>();
  // init() is signaling-driven ("init" fires on every (re)open), so two closely-spaced
  // reconnects can otherwise run init() concurrently: the second overwrites
  // publishingPeerConnection/subscribingPeerConnection out from under the first, which is
  // still polling the old one in waitForPublishConnected. Serializing init() end-to-end means
  // there is only ever one publishing/subscribing peer connection in flight at a time.
  private initMutex: Mutex = new Mutex();

  private publishedStreams: Map<string, PublishedStream> = new Map();
  private subscribedStreams: Map<string, StreamMetadata> = new Map();

  // Current SDP revision for the subscribing peer; used to reject outdated SDP offers
  private subscribingPeerConnectionSdpRevision = 0;
  // Current SDP revision for the publishing peer's gateway-initiated ICE restarts; same purpose.
  private publishingPeerConnectionSdpRevision = 0;

  private localDtmfSenders: Map<string, RTCDTMFSender> = new Map();

  private streamAvailableHandler?: { (event: RtcStream): void };
  private streamUnavailableHandler?: { (event: RtcStream): void };
  private readyHandler?: { (readyMetadata: ReadyMetadata): void };
  private dtmfSentHandler?: DtmfSentHandler;
  private errorHandler?: { (error: Error): void };
  private streamRecoveredHandler?: { (event: StreamRecoveredEvent): void };
  private reconnectingHandler?: { (): void };
  private reconnectedHandler?: { (): void };

  // The streams handed to the application on onStreamAvailable, kept stable while the media behind them moves
  private remoteStreams: RemoteStreams = new RemoteStreams();

  // Subscribing peer connections that are no longer current but stay open while the application's
  // streams may hold their tracks: closing one ends those tracks, and a media element whose stream
  // holds only ended tracks stops playing and does not resume when a new track is added
  private retainedSubscribingPeers: Set<RTCPeerConnection> = new Set();

  // True while init() builds peer connections; a recovery cannot complete before it finishes
  private buildingPeers = false;

  // Settles once the peer connections init() is building are installed, or once that build ends
  // without them. The gateway may send its next offer for a new connection as soon as it has the
  // answer to that connection's first offer, before the SDK has installed it; such an offer waits
  // here and is then applied to the new connection instead of being refused.
  private peersInstalled: Promise<void> = Promise.resolve();

  // Gateway offers waiting at that gate or being applied. A recovery is not complete while any is,
  // so streamRecovered never reports a session with an offer of the recovery round still unapplied.
  private offersInProgress = 0;

  // One watchdog per heartbeat data channel; reset by each gateway PING
  private heartbeatWatchdogs: Map<RTCDataChannel, ReturnType<typeof setTimeout>> = new Map();

  // Caller identity for pending subscribe tracks, keyed by track id. The gateway
  // negotiates a fresh subscribe track per call and rides the call's metadata on
  // the same sdpOffer that adds it (SubscribeSdpOffer.trackMetadata). We stash it
  // here when the offer arrives and attach it to onStreamAvailable when the
  // matching ontrack fires. Entries are cleared once consumed.
  private subscribeTrackMetadata: Map<string, TrackMetadata> = new Map();
  // The same details keyed by stream id, from gateways that send streamMetadata; looked up first
  private subscribeStreamMetadata: Map<string, TrackMetadata> = new Map();

  // The stream and track each m-section of the subscribe offer being applied carries, by mid: the
  // track id the gateway keyed a call's details by, which a reused receiver's track does not have
  private offeredSubscribeTracks: Map<string, OfferedTrack> = new Map();

  // The callbacks that wait for a recovery's outcome: announcements of calls first offered during
  // the recovery, and the ends of calls the application holds. Their batches stop once the
  // application calls disconnect(), which signaling counts.
  private recoveryCallbacks = new RecoveryCallbacks(() => this.signaling.disconnectCount);
  // publish() calls whose offer was written and whose answer was lost with the connection, waiting for
  // the recovery to re-publish their stream (awaitRecoveryForPublish)
  private publishesAwaitingRecovery: { streamId: string; resolve: () => void; reject: (error: Error) => void }[] = [];
  // Every publish() from its call until it settles
  private publishesInProgress = new Set<PublishInProgress>();

  /**
   * Construct a new instance of BandwidthRtc
   * @param logLevel desired log level for logs that will appear in the browser's console, optional
   */
  constructor(logLevel?: LogLevel) {
    if (logLevel) {
      logger.level = logLevel;
    }

    this.diagnosticsBatcher = new DiagnosticsBatcher();
    this.signaling = new Signaling(this.diagnosticsBatcher);
    // Registered once: the Signaling instance outlives connect()/disconnect() cycles, so registering
    // in connect() would stack another copy of each handler on every reconnect of this instance.
    this.signaling.on("ready", this.handleReady.bind(this));
    this.signaling.on("sdpOffer", this.handleSdpOffer.bind(this));
    this.signaling.on("init", this.init.bind(this));
    this.signaling.on("fatalError", this.handleError.bind(this));
    this.signaling.on("disconnected", () => {
      this.endCallStatsTraces("signaling disconnected");
      this.stopHeartbeatWatchdogs();
      this.closeRetainedSubscribingPeers();
      // A later session must not offer these to the gateway as streams to recover
      this.remoteStreams.clear();
      this.recoveryCallbacks.clear();
    });
    // Fired once per loss, when the recovery starts; a failed attempt of the same recovery does not fire it again
    this.signaling.on("connectionLost", () => {
      this.stopHeartbeatWatchdogs();
      callApp("onReconnecting", this.reconnectingHandler);
    });
    this.signaling.on("recovered", (result: RecoverSessionResult) => this.init(result, true, true));
    this.signaling.on("sessionEnded", (error: Error) => this.handleSessionEnded(error));
    // Called as each recovery attempt starts. A call stream first offered during an earlier, failed
    // attempt is forgotten first, so the list presents only the streams the application holds.
    this.signaling.setRecoverSessionParams(() => {
      this.dropUnannouncedStreams();
      this.recoveryCallbacks.dropError();
      return this.recoverSessionParams();
    });

    this.setMicEnabled = this.setMicEnabled.bind(this);
    this.setCameraEnabled = this.setCameraEnabled.bind(this);

    this.setupNewPeerConnection = this.setupNewPeerConnection.bind(this);
  }

  /**
   * Connect to the Bandwidth WebRTC platform
   *
   * Until the gateway has answered the session setup, a connection it closes with code 1001 (going
   * away), or a first connection that never opens, is retried about once a second for up to
   * `recoveryWindowMs` from the first failure; then the returned promise rejects once with a terminal
   * `CONNECT_FAILED` (a retry already open when the window ends goes on). A connection closed with any
   * other code before the setup is answered rejects it at once, the same way. After the setup answer a
   * lost connection is recovered (see README, "Session recovery"); a call still waiting for `ready`
   * then settles with that recovery. A `publish()` still in progress inside the SDK when the
   * connection is lost (waiting for media, the publish lock or its offer) is never sent on a later
   * connection: it fails with `Not connected: recovering`, or with a not-connected error if the
   * session is already back or over. A `publish()` whose offer had already gone out when the
   * connection was lost is kept: it completes once the recovery has republished its stream, or fails
   * with the terminal error, or with a not-connected error on `disconnect()`. An `unpublish()` always
   * succeeds locally; one in progress at the loss resolves with its local release, and its request is
   * never sent.
   * @param authParams connection credentials
   * @param options additional connection options; usually unnecessary
   */
  async connect(authParams: RtcAuthParams, options?: RtcOptions) {
    if (this.signaling.isRecovering) {
      // The session is being reconnected: nothing new starts, and the call settles with that outcome
      await this.signaling.connect(authParams, options);
      return;
    }
    this.options = options;

    logger.info("Connecting to Bandwidth WebRTC");
    // A connect() that replaces a live session ends that call here, before signaling reports it as disconnected
    this.endCallStatsTraces("connect");
    await this.signaling.connect(authParams, options);
    logger.info("Successfully connected");
    this.startCallStatsTrace();
  }

  /**
   * Set the log level for logs that will appear in the browser's console
   * Defaults to "warn"
   * @param logLevel log level
   */
  setLogLevel(logLevel: LogLevel) {
    logger.level = logLevel;
  }

  /**
   * Set the function that will be called when a subscribed stream becomes available. A call first
   * offered while the session reconnects is announced once it has reconnected, after onReconnected.
   * @param callback callback function
   */
  onStreamAvailable(callback: { (event: RtcStream): void }): void {
    this.streamAvailableHandler = callback;
  }

  /**
   * Set the function that will be called when a subscribed stream becomes unavailable
   * @param callback callback function
   */
  onStreamUnavailable(callback: { (event: RtcStream): void }): void {
    this.streamUnavailableHandler = callback;
  }

  /**
   * Set the function that will be called when the Bandwidth WebRTC platform is ready
   * @param callback callback function
   */
  onReady(callback: { (readyMetadata: ReadyMetadata): void }): void {
    this.readyHandler = callback;
  }

  /**
   * Set the function that will be called each time a DTMF tone is actually played
   * on a published stream (fires once per tone via the native RTCDTMFSender "tonechange" event).
   * @param callback callback function
   */
  onDtmfSent(callback: DtmfSentHandler): void {
    this.dtmfSentHandler = callback;
  }

  /**
   * Set the function that will be called when the SDK hits an error that leaves the
   * session unusable and cannot be recovered from internally, such as a failure to
   * republish media after the websocket reconnected, or a reconnect the gateway
   * refused. Without this the application has no way to tell a healthy session from
   * one that is connected but can no longer send or receive media.
   * @param callback callback function
   */
  onError(callback: { (error: Error): void }): void {
    this.errorHandler = callback;
  }

  /**
   * Set the function that will be called when a call stream survived a lost connection. The
   * application keeps the MediaStream it received on onStreamAvailable: the SDK swaps the new
   * remote tracks into it, so this is informational. Remote track ids change; the event maps
   * old ids to new ones.
   * @param callback callback function
   */
  onStreamRecovered(callback: { (event: StreamRecoveredEvent): void }): void {
    this.streamRecoveredHandler = callback;
  }

  /**
   * Set the function that will be called when the session's connection is lost and the SDK starts
   * reconnecting it. Called once per loss, however many attempts the reconnect takes. Until the
   * session has reconnected, every action (hang-up, accept, decline, outbound request, publish)
   * fails at once with the "Not connected: recovering" error. Not called after disconnect().
   *
   * The session "reconnects" (onReconnecting, onReconnected); a call stream "is recovered"
   * (onStreamRecovered).
   * @param callback callback function
   */
  onReconnecting(callback: { (): void }): void {
    this.reconnectingHandler = callback;
  }

  /**
   * Set the function that will be called once the session has reconnected after onReconnecting,
   * also when no call stream survived the outage. By then each call stream that ended during the
   * outage has had its onStreamUnavailable and each that survived its onStreamRecovered; actions
   * made from here on are sent. If the session cannot be reconnected, this is not called: onError
   * reports the terminal error instead. Not called after disconnect().
   * @param callback callback function
   */
  onReconnected(callback: { (): void }): void {
    this.reconnectedHandler = callback;
  }

  /**
   * Publish media to the Bandwidth WebRTC platform
   *
   * This function can publish an existing MediaStream, or it can create and publish a new media stream from MediaStreamConstraints
   * @param input existing media or specific constraints to publish; optional, defaults to basic audio/video constraints
   * @param audioLevelChangeHandler handler that can be called when the audio level of the published stream changes (optional)
   * @param alias stream alias/tag that will be included in subscription events and billing records, should not be PII (optional)
   * @param codecPreferences preferences for which codecs to use when publishing; optional, defaults to the default codec preferences
   * @returns a promise that resolves to a RtcStream object representing the published stream
   */
  async publish(
    input?: MediaStreamConstraints | MediaStream,
    audioLevelChangeHandler?: AudioLevelChangeHandler,
    alias?: string,
    codecPreferences?: CodecPreferences,
  ): Promise<RtcStream> {
    const progress: PublishInProgress = { step: "preparing" };
    this.publishesInProgress.add(progress);
    try {
      return await this.publishStream(progress, input, audioLevelChangeHandler, alias, codecPreferences);
    } catch (err) {
      // The application's own disconnect() met this publish() before its offer was sent, or while its
      // answer was applied: it fails saying so. One whose offer was sent and waits for its answer keeps
      // the not-connected error of its lost request, and one kept across a loss settles on its own terms.
      const { step, sessionEnd } = progress;
      if (sessionEnd?.by === "disconnect" && step !== "keptForRecovery" && step !== "awaitingAnswer") {
        throw new BandwidthRtcError(PUBLISH_FAILED_DISCONNECTED_MESSAGE);
      }
      // The session ended for good while this publish() was in progress, at whatever step: it fails with
      // that terminal error, as one kept across a loss does when the recovery ends.
      if (sessionEnd?.by === "end" && step !== "keptForRecovery") {
        throw sessionEnd.error;
      }
      throw err;
    } finally {
      this.publishesInProgress.delete(progress);
    }
  }

  private async publishStream(
    progress: PublishInProgress,
    input?: MediaStreamConstraints | MediaStream,
    audioLevelChangeHandler?: AudioLevelChangeHandler,
    alias?: string,
    codecPreferences?: CodecPreferences,
  ): Promise<RtcStream> {
    if (this.signaling.isRecovering) {
      throw recoveringError();
    }
    // The socket this publish starts on: its offer goes out on that socket or not at all
    const socketId = this.signaling.socketId;
    // Cast or create a MediaStream from the input
    let mediaStream: MediaStream;
    // Only set when we acquired the stream ourselves; retained so ended tracks can be re-acquired.
    let constraints: MediaStreamConstraints | undefined;
    if (input && this.isMediaStream(input)) {
      // @ts-ignore
      mediaStream = input;
    } else {
      constraints = { audio: true, video: true };
      if (typeof input === "object") {
        constraints = input as MediaStreamConstraints;
      }
      mediaStream = await navigator.mediaDevices.getUserMedia(constraints);
    }

    // The connection may have been lost while the microphone was asked for. A session that is being
    // recovered can have no publishing connection at all (the rebuild replaces it), which is not the
    // application's mistake: the publish fails as during the rest of the recovery, and is not sent later.
    const lostMeanwhile = this.connectionLostSince(socketId, "offerSdp");
    if (lostMeanwhile) {
      // Media the SDK captured for this publish has no other owner: the application never got it
      if (constraints) {
        mediaStream.getTracks().forEach((track) => track.stop());
      }
      throw lostMeanwhile;
    }

    // Create the publishing RTCPeerConnection if this is the first time publishing
    if (!this.publishingPeerConnection) {
      // Throw error
      throw new Error("No publishing RTCPeerConnection, call connect() first");
    }

    logger.info(`Publishing mediaStream ${mediaStream.id} (${alias})`);

    const publishMetadata: StreamPublishMetadata = {};
    if (alias) {
      publishMetadata.alias = alias;
    }

    let audioLevelDetector: AudioLevelDetector | undefined;
    if (audioLevelChangeHandler) {
      audioLevelDetector = new AudioLevelDetector({
        mediaStream: mediaStream,
      });
      audioLevelDetector.on("audioLevelChange", (audioLevel: AudioLevel) => callApp("audioLevelChangeHandler", audioLevelChangeHandler, audioLevel));
    }

    // The connection may be lost while this publish waits for the microphone, the publish lock or its
    // offer. Its offer is then not sent at all, now or later.
    const refuseIfLost = () => {
      const lost = this.connectionLostSince(socketId, "offerSdp");
      if (lost) {
        progress.step = "notSent";
        throw lost;
      }
    };

    // addStreamToPublishingPeerConnection, the publishedStreams entry, and the negotiation all
    // have to happen atomically: an unpublish() racing in between would otherwise remove a
    // transceiver mid-offer, or renegotiate before this stream's track is even attached.
    let remoteSdpAnswer: SdpAnswer | undefined;
    try {
      remoteSdpAnswer = await this.publishMutex.runExclusive(async () => {
        refuseIfLost();
        const pc = this.publishingPeerConnection!;
        const previous = this.publishedStreams.get(mediaStream.id);
        const hadDtmfSender = this.localDtmfSenders.has(mediaStream.id);
        const added = this.addStreamToPublishingPeerConnection(mediaStream, codecPreferences);
        this.publishedStreams.set(mediaStream.id, {
          mediaStream: mediaStream,
          metadata: publishMetadata,
          codecPreferences: codecPreferences,
          constraints: constraints,
          audioLevelDetector: audioLevelDetector,
        });
        try {
          return await this.negotiatePublishSdp(
            false,
            // Right before the offer is handed to the socket, with no wait in between
            () => {
              refuseIfLost();
              progress.step = "awaitingAnswer";
            },
            () => {
              progress.step = "applyingAnswer";
            },
          );
        } catch (err) {
          if (progress.step === "notSent") {
            // Nothing of this publish reached the gateway: take the stream back, so no recovery
            // presents or re-publishes a stream whose publish() failed
            this.withdrawUnsentPublish(pc, added, mediaStream, previous, hadDtmfSender);
          } else if ((progress.step === "awaitingAnswer" || progress.step === "applyingAnswer") && this.lostToRecovery(socketId)) {
            // The offer went out and the connection was lost before its answer was applied: the stream
            // is kept. The lock is released here, so the recovery can re-publish it.
            progress.step = "keptForRecovery";
            return undefined;
          }
          throw err;
        }
      });
    } catch (err) {
      const notSent = progress.step === "notSent";
      if (notSent || progress.sessionEnd?.by === "end") {
        // The session ended for good with the offer sent: the stream is not published in any session
        if (!notSent && this.publishedStreams.get(mediaStream.id)?.mediaStream === mediaStream) {
          this.publishedStreams.delete(mediaStream.id);
          this.localDtmfSenders.delete(mediaStream.id);
        }
        audioLevelDetector?.stop();
        // Media the SDK captured for this publish has no other owner: the application never got it
        if (constraints) {
          mediaStream.getTracks().forEach((track) => track.stop());
        }
      }
      throw err;
    }
    if (progress.step === "keptForRecovery") {
      await this.awaitRecoveryForPublish(mediaStream, constraints, audioLevelDetector);
    }
    // TODO:
    // const remoteStreamMetadata = remoteSdpAnswer.streamMetadata[mediaStream.id];

    return {
      mediaStream: mediaStream,
      mediaTypes: [MediaType.AUDIO],
      // TODO:
      // mediaTypes: remoteStreamMetadata ? remoteStreamMetadata.mediaTypes : [MediaType.APPLICATION],
    };
  }

  /**
   * Unpublish one or more streams.
   * @param streams streams to unpublish; leave empty to unpublish all streams
   */
  async unpublish(...streams: RtcStream[] | string[]) {
    logger.info("Unpublishing media streams", streams);
    let publishedStreams: PublishedStream[] = [];
    for (let stream of streams) {
      if (typeof stream === "string") {
        let s = this.publishedStreams.get(stream);
        if (s) {
          publishedStreams.push(s);
        }
      } else {
        // Look up the stored entry first so its audioLevelDetector gets cleaned up too;
        // fall back to a synthetic entry for a stream the SDK never tracked.
        publishedStreams.push(this.publishedStreams.get(stream.mediaStream!.id) ?? { mediaStream: stream.mediaStream! });
      }
    }

    // An empty list here only means "unpublish everything" when the caller passed zero
    // arguments. If arguments were given but none resolved to a known stream (e.g. an
    // unknown id), cleaning up with an empty list would otherwise unpublish everything.
    if (streams.length > 0 && publishedStreams.length === 0) {
      logger.warn("unpublish: none of the given streams are currently published", streams);
      return;
    }

    if (!this.publishingPeerConnection) {
      // Nothing to renegotiate with the gateway; just release local resources.
      this.cleanupPublishedStreams(...publishedStreams);
      return;
    }

    if (this.signaling.isRecovering) {
      // The publishing connection is rebuilt when the session is back, and only streams still
      // published are added to it, so releasing them here is all the unpublish needs.
      await this.publishMutex.runExclusive(async () => {
        this.cleanupPublishedStreams(...publishedStreams);
      });
      return;
    }

    // The socket this unpublish starts on: its offer goes out on that socket or not at all
    const socketId = this.signaling.socketId;

    // Stop local media first so unpublish takes effect even if renegotiation fails. The
    // mutex keeps transceiver removal out of an in-flight negotiation.
    await this.publishMutex.runExclusive(async () => {
      this.cleanupPublishedStreams(...publishedStreams);
    });

    try {
      // The gateway rejects offers until the publish peer is connected. Wait outside the
      // mutex so a gateway-initiated ICE restart is not blocked; a renegotiation in between
      // already carries the removed transceivers, which makes ours a no-op.
      await this.waitForPublishConnected();
      await this.offerPublishSdp(false, () => {
        const lost = this.connectionLostSince(socketId, "offerSdp");
        if (lost) {
          throw lost;
        }
      });
    } catch (err) {
      // The connection was lost while this unpublish waited. As for an unpublish made during a
      // recovery, the local release is the whole of it: it succeeds, its offer is never sent, and a
      // recovery presents only the streams still published.
      if (this.connectionLostSince(socketId, "offerSdp")) {
        logger.info("unpublish: the connection was lost before the renegotiation; released locally", err);
        return;
      }
      throw new BandwidthRtcError(`Stream(s) were unpublished locally, but renegotiation with the gateway failed: ${err}`);
    }
  }

  /**
   * Returns an array of available video input devices
   */
  getVideoInputs(): Promise<MediaDeviceInfo[]> {
    return this.getMediaDevices("videoinput");
  }

  /**
   * Returns an array of available audio input devices
   */
  getAudioInputs(): Promise<MediaDeviceInfo[]> {
    return this.getMediaDevices("audioinput");
  }

  /**
   * Returns an array of available audio output devices
   */
  getAudioOutputs(): Promise<MediaDeviceInfo[]> {
    return this.getMediaDevices("audiooutput");
  }

  /**
   * Returns an array of available media devices, optionally filtered by device kind
   * @param filter Device kind to filter on
   */
  async getMediaDevices(filter?: string): Promise<MediaDeviceInfo[]> {
    let devices = await navigator.mediaDevices.enumerateDevices();

    if (filter) {
      devices = devices.filter((device) => device.kind === filter);
    }

    return devices;
  }

  /**
   * Send DTMF tones via the browser's native RTCDTMFSender (RFC 4733).
   * @param tone The DTMF tones to send - a string composed of the characters [0-9,*,#,A-D,\,]*
   * @param streamId The optional stream id to send on; defaults to all published streams.
   * @param duration Tone duration in milliseconds (default: 100). Must be between 40 and 6000.
   * @param interToneGap Gap between tones in milliseconds (default: 70). Minimum 30.
   */
  sendDtmf(tone: string, streamId?: string, duration: number = 100, interToneGap: number = 70) {
    if (this.signaling.isRecovering) {
      // Nothing is kept for later. Like the other ways DTMF is not sent, this is logged, not thrown.
      logger.warn(`sendDtmf: not sent: ${RECOVERING_MESSAGE}`);
      return;
    }
    const insert = (dtmfSender: RTCDTMFSender, id: string) => {
      if (!dtmfSender.canInsertDTMF) {
        logger.warn(`sendDtmf: DTMF sender for stream ${id} is not ready (canInsertDTMF is false); skipping`);
        return;
      }
      try {
        dtmfSender.insertDTMF(tone, duration, interToneGap);
      } catch (err) {
        logger.warn(`sendDtmf: insertDTMF failed for stream ${id}`, err);
      }
    };

    if (streamId) {
      const dtmfSender = this.localDtmfSenders.get(streamId);
      if (dtmfSender) {
        insert(dtmfSender, streamId);
      } else {
        logger.warn(`sendDtmf: no DTMF sender registered for stream ${streamId}`);
      }
    } else {
      this.localDtmfSenders.forEach(insert);
    }
  }

  /**
   * Enable/disable the mic (audio tracks)
   * @param enabled whether audio streams should be enabled
   * @param stream specific stream to operate on; optional, defaults to all streams
   */
  setMicEnabled(enabled: boolean, stream?: RtcStream | string) {
    logger.info(`Setting microphone enabled: ${enabled}`);
    if (stream && typeof stream !== "string") {
      stream = stream.mediaStream!.id;
    }
    [...this.publishedStreams]
      .filter(([msid]) => !stream || stream === msid)
      .forEach(([, stream]) => stream.mediaStream.getAudioTracks().forEach((track) => (track.enabled = enabled)));
  }

  /**
   * Enable/disable the camera (video tracks)
   * @param enabled whether video streams should be enabled
   * @param stream specific stream to operate on; optional, defaults to all streams
   */
  setCameraEnabled(enabled: boolean, stream?: RtcStream | string) {
    logger.info(`Setting camera enabled: ${enabled}`);
    if (stream && typeof stream !== "string") {
      stream = stream.mediaStream!.id;
    }
    [...this.publishedStreams]
      .filter(([msid]) => !stream || stream === msid)
      .forEach(([, stream]) => stream.mediaStream.getVideoTracks().forEach((track) => (track.enabled = enabled)));
  }

  /**
   * Get a call quality snapshot from the native WebRTC stats, including RTCP data from the remote receiver
   * @param previousSnapshot optional earlier snapshot, used to compute inbound/outbound bitrate
   */
  async getCallStats(previousSnapshot?: CallStatsSnapshot): Promise<CallStatsSnapshot> {
    return (await this.collectCallStats(previousSnapshot)).snapshot;
  }

  // complete is false when a getStats call failed, so the zeroed fields are not real measurements
  private async collectCallStats(previousSnapshot?: CallStatsSnapshot): Promise<{ snapshot: CallStatsSnapshot; complete: boolean }> {
    let complete = true;
    const snapshot: CallStatsSnapshot = {
      packetsReceived: 0,
      packetsLost: 0,
      bytesReceived: 0,
      jitter: 0,
      audioLevel: 0,
      packetsSent: 0,
      bytesSent: 0,
      roundTripTime: 0,
      codec: "unknown",
      inboundBitrate: 0,
      outboundBitrate: 0,
      timestamp: 0,
      remoteFractionLost: 0,
      remoteJitter: 0,
      rtcpRoundTripTime: 0,
      publishPeer: { packetsSent: 0, bytesSent: 0, packetsReceived: 0, bytesReceived: 0 },
      subscribePeer: { packetsSent: 0, bytesSent: 0, packetsReceived: 0, bytesReceived: 0 },
    };
    // Read the peer connections now; they are replaced on reconnect
    const subPc = this.subscribingPeerConnection;
    const pubPc = this.publishingPeerConnection;
    const [subReport, pubReport] = await Promise.all([
      subPc &&
        this.onPeer(subPc, subPc.getStats()).catch((err) => {
          complete = false;
          logger.warn("getCallStats: subscribing getStats failed", err);
        }),
      pubPc &&
        this.onPeer(pubPc, pubPc.getStats()).catch((err) => {
          complete = false;
          logger.warn("getCallStats: publishing getStats failed", err);
        }),
    ]);

    // With several audio streams (e.g. a conference), counters are summed and quality fields keep the worst/loudest value
    let codecId: string | undefined;
    let selectedPairId: string | undefined;
    let fallbackPair: any;
    subReport?.forEach((stat: any) => {
      if (stat.type === "inbound-rtp" && stat.kind === "audio") {
        snapshot.packetsReceived += stat.packetsReceived ?? 0;
        snapshot.packetsLost += stat.packetsLost ?? 0;
        snapshot.bytesReceived += stat.bytesReceived ?? 0;
        snapshot.subscribePeer.packetsReceived += stat.packetsReceived ?? 0;
        snapshot.subscribePeer.bytesReceived += stat.bytesReceived ?? 0;
        snapshot.jitter = Math.max(snapshot.jitter, stat.jitter ?? 0);
        snapshot.audioLevel = Math.max(snapshot.audioLevel, stat.audioLevel ?? 0);
        codecId = codecId ?? stat.codecId;
      } else if (stat.type === "outbound-rtp" && stat.kind === "audio") {
        snapshot.subscribePeer.packetsSent += stat.packetsSent ?? 0;
        snapshot.subscribePeer.bytesSent += stat.bytesSent ?? 0;
      } else if (stat.type === "transport") {
        selectedPairId = stat.selectedCandidatePairId;
      } else if (stat.type === "candidate-pair" && (stat.selected || (stat.nominated && stat.state === "succeeded"))) {
        // Firefox has no transport stat and marks the active pair with the non-standard "selected"
        fallbackPair = stat;
      }
    });
    const activePair = (selectedPairId && subReport?.get(selectedPairId)) || fallbackPair;
    snapshot.roundTripTime = activePair?.currentRoundTripTime ?? 0;
    const mimeType = codecId ? subReport?.get(codecId)?.mimeType : undefined;
    if (mimeType) {
      snapshot.codec = mimeType.replace(/^audio\//, "");
    }

    pubReport?.forEach((stat: any) => {
      if (stat.kind !== "audio") {
        return;
      }
      if (stat.type === "outbound-rtp") {
        snapshot.packetsSent += stat.packetsSent ?? 0;
        snapshot.bytesSent += stat.bytesSent ?? 0;
        snapshot.publishPeer.packetsSent += stat.packetsSent ?? 0;
        snapshot.publishPeer.bytesSent += stat.bytesSent ?? 0;
      } else if (stat.type === "inbound-rtp") {
        snapshot.publishPeer.packetsReceived += stat.packetsReceived ?? 0;
        snapshot.publishPeer.bytesReceived += stat.bytesReceived ?? 0;
      } else if (stat.type === "remote-inbound-rtp") {
        snapshot.remoteFractionLost = Math.max(snapshot.remoteFractionLost, stat.fractionLost ?? 0);
        snapshot.remoteJitter = Math.max(snapshot.remoteJitter, stat.jitter ?? 0);
        snapshot.rtcpRoundTripTime = Math.max(snapshot.rtcpRoundTripTime, stat.roundTripTime ?? 0);
      }
    });

    snapshot.timestamp = Date.now() / 1000;
    const timeDelta = previousSnapshot ? snapshot.timestamp - previousSnapshot.timestamp : 0;
    if (previousSnapshot && timeDelta > 0) {
      snapshot.inboundBitrate = (Math.max(0, snapshot.bytesReceived - previousSnapshot.bytesReceived) * 8) / timeDelta;
      snapshot.outboundBitrate = (Math.max(0, snapshot.bytesSent - previousSnapshot.bytesSent) * 8) / timeDelta;
    }
    return { snapshot, complete };
  }

  private startCallStatsTrace() {
    // Each connect() starts a fresh trace: no timer or baseline carries over from an earlier call
    this.stopCallStatsTrace();
    this.callStatsTraceTimer = setInterval(() => this.tracePeriodicCallStats(), CALL_STATS_TRACE_INTERVAL_MS);
  }

  private stopCallStatsTrace() {
    if (this.callStatsTraceTimer) {
      clearInterval(this.callStatsTraceTimer);
      this.callStatsTraceTimer = undefined;
    }
    this.lastTracedCallStats = undefined;
  }

  /**
   * Log one last snapshot and stop the trace. No-op when no trace is running, so the several paths
   * that end a call can all call it. Must run before the peer connections close: the getStats reads
   * start synchronously here.
   */
  private endCallStatsTrace(reason: string) {
    if (!this.callStatsTraceTimer) {
      return;
    }
    const baseline = this.lastTracedCallStats;
    this.stopCallStatsTrace();
    void this.traceCallStats(`Final call stats (${reason})`, baseline);
  }

  /** Ends both traces. Must run before the peer connections close, see endCallStatsTrace. */
  private endCallStatsTraces(reason: string) {
    this.endCallStatsTrace(reason);
    this.endInCallStatsTrace(reason);
  }

  // Only called on the idle to in-call transition, so no timer or baseline is left to reset
  private startInCallStatsTrace() {
    this.inCallStatsTraceTimer = setInterval(() => this.traceInCallStats(), IN_CALL_STATS_TRACE_INTERVAL_MS);
  }

  private stopInCallStatsTrace() {
    if (this.inCallStatsTraceTimer) {
      clearInterval(this.inCallStatsTraceTimer);
      this.inCallStatsTraceTimer = undefined;
    }
    this.lastInCallTracedStats = undefined;
    this.preRenegotiationCallStats = undefined;
    this.activeCallStreamIds.clear();
  }

  /** Same contract as endCallStatsTrace, for the in-call trace. Also forgets the active call streams. */
  private endInCallStatsTrace(reason: string) {
    if (!this.inCallStatsTraceTimer) {
      return;
    }
    const baseline = this.lastInCallTracedStats;
    const preRenegotiation = this.preRenegotiationCallStats;
    this.stopInCallStatsTrace();
    const label = `Final in-call stats (${reason})`;
    // A fresh read would miss the ended call's inbound stats, so log the one taken before the re-offer
    if (reason === CALL_ENDED_REASON && preRenegotiation) {
      logger.debug(label, preRenegotiation);
      return;
    }
    void this.traceCallStats(label, baseline);
  }

  // Runs under subscribeMutex, before setRemoteDescription. Always clears the stash first so a failed read never leaves an older one.
  private async stashPreRenegotiationCallStats() {
    this.preRenegotiationCallStats = undefined;
    const timer = this.inCallStatsTraceTimer;
    if (!timer) {
      return;
    }
    try {
      const { snapshot, complete } = await this.collectCallStats(this.lastInCallTracedStats);
      // The trace ended or restarted while the read was in flight: the result belongs to an earlier call
      if (complete && this.inCallStatsTraceTimer === timer) {
        this.preRenegotiationCallStats = snapshot;
      }
    } catch (err) {
      logger.warn("Pre-renegotiation call stats failed", err);
    }
  }

  private async traceInCallStats() {
    const timer = this.inCallStatsTraceTimer;
    const snapshot = await this.traceCallStats("In-call stats", this.lastInCallTracedStats);
    // The trace ended or restarted while the read was in flight: the result belongs to an earlier call
    if (snapshot && this.inCallStatsTraceTimer === timer) {
      this.lastInCallTracedStats = snapshot;
    }
  }

  private async tracePeriodicCallStats() {
    const timer = this.callStatsTraceTimer;
    const snapshot = await this.traceCallStats("Call stats", this.lastTracedCallStats);
    // The trace ended or restarted while the read was in flight: the result belongs to an earlier call
    if (snapshot && this.callStatsTraceTimer === timer) {
      this.lastTracedCallStats = snapshot;
    }
  }

  /** Logs a snapshot. Returns it only when complete, so a failed read is never used as a bitrate baseline. */
  private async traceCallStats(label: string, baseline?: CallStatsSnapshot): Promise<CallStatsSnapshot | undefined> {
    // Between a teardown and the next reconnect there is nothing to measure
    if (!this.publishingPeerConnection && !this.subscribingPeerConnection) {
      logger.debug(`${label} skipped: no peer connection`);
      return undefined;
    }
    try {
      const { snapshot, complete } = await this.collectCallStats(baseline);
      logger.debug(complete ? label : `${label} (incomplete)`, snapshot);
      return complete ? snapshot : undefined;
    } catch (err) {
      logger.warn(`${label} failed`, err);
      return undefined;
    }
  }

  /**
   * Disconnect from the Bandwidth WebRTC platform, and tear down all published streams
   */
  disconnect() {
    logger.info("Disconnecting");
    this.publishesInProgress.forEach((progress) => {
      if (!progress.sessionEnd) {
        progress.sessionEnd = { by: "disconnect" };
      }
    });
    this.settlePublishesAwaitingRecovery(new BandwidthRtcError(`Cannot call "offerSdp": not connected`));
    this.endCallStatsTraces("disconnect");
    this.stopHeartbeatWatchdogs();
    this.cleanupPublishedStreams();
    this.closePeer(this.publishingPeerConnection);
    this.closePeer(this.subscribingPeerConnection);
    this.publishingPeerConnection = undefined;
    this.subscribingPeerConnection = undefined;
    this.closeRetainedSubscribingPeers();
    this.remoteStreams.clear();
    this.recoveryCallbacks.clear();
    // While reconnecting, signaling sends the leave once the session is back. A peer-connection
    // build still running stops, because the socket it was started for is dropped here.
    this.signaling.disconnect();
  }

  requestOutboundConnection(id: string, type: EndpointType): Promise<OutboundConnectionResult> {
    return this.unlessRecovering(() => this.signaling.requestOutboundConnection(id, type));
  }

  hangupConnection(endpoint: string, type: EndpointType): Promise<HangupResult> {
    return this.unlessRecovering(() => this.signaling.hangupConnection(endpoint, type));
  }

  acceptStream(): Promise<void> {
    return this.unlessRecovering(() => this.signaling.acceptStream());
  }

  declineStream(): Promise<void> {
    return this.unlessRecovering(() => this.signaling.declineStream());
  }

  /**
   * Runs an application action now, or, while the session is being recovered, fails it at once.
   * Nothing is kept for later: the application calls again once the session is back. A hang-up acts
   * only on a call that exists when it is made.
   */
  private unlessRecovering<T>(run: () => Promise<T>): Promise<T> {
    if (this.signaling.isRecovering) {
      return Promise.reject(recoveringError());
    }
    return run();
  }

  /**
   * publish() and unpublish() wait inside the SDK after their connected check (for the microphone,
   * the publish lock, the publish peer, their offer), and the connection can be lost meanwhile. Their
   * request goes out only on the socket they started on: a recovery's socket carries nothing but the
   * recovery's own requests until it completes, and nothing is kept to send later. Returns the error
   * such an action fails with when that socket is gone (the recovering error while the session is
   * being recovered, the not-connected error otherwise), or undefined when it is still the session's.
   */
  private connectionLostSince(socketId: number, method: string): BandwidthRtcError | undefined {
    if (this.signaling.isRecovering) {
      return recoveringError();
    }
    if (this.signaling.socketId !== socketId) {
      return new BandwidthRtcError(`Cannot call "${method}": not connected`);
    }
    return undefined;
  }

  /**
   * Whether the connection a request was written on was lost, and the session is being recovered.
   * disconnect(), or a close that ends the session, fails such a request too but leaves no recovery,
   * so for them this is false.
   *
   * Why this is right when the request's failure is seen: a loss (Signaling.connectionLost) first
   * drops the socket, which rejects every request still waiting on it, and only then sets the
   * recovering state. Both happen in one synchronous turn, and a rejection reaches its awaiting code
   * only as a microtask after that turn, so by then the state is already recovering. This depends on
   * closeSocket() and the state change staying in one synchronous turn: if either became
   * asynchronous, a publish() whose answer was lost with the connection would fail instead of being
   * kept for the recovery.
   */
  private lostToRecovery(socketId: number): boolean {
    return this.signaling.isRecovering && this.signaling.socketId !== socketId;
  }

  /**
   * The one request the SDK carries across a loss (the application's choice for publish()): a
   * publish() whose offer was written and whose answer was lost with the connection. Its stream
   * stayed published, so the recovery presents it and re-publishes it with the others, and this
   * publish() completes when the recovery completes. It fails with the terminal error if the session
   * ends for good, with the rebuild's error if re-publishing its stream failed, and with the
   * not-connected error on disconnect() or if the stream is unpublished meanwhile. Its stream is then
   * taken off the publishing connection and released; media the SDK captured for it is stopped, a
   * stream the application passed in is not.
   */
  private awaitRecoveryForPublish(
    mediaStream: MediaStream,
    constraints: MediaStreamConstraints | undefined,
    audioLevelDetector: AudioLevelDetector | undefined,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.publishesAwaitingRecovery.push({
        streamId: mediaStream.id,
        resolve,
        reject: (error: Error) => {
          const pc = this.publishingPeerConnection;
          const tracks = mediaStream.getTracks();
          for (const transceiver of pc?.getTransceivers() ?? []) {
            if (transceiver.sender.track && tracks.includes(transceiver.sender.track)) {
              try {
                pc!.removeTrack(transceiver.sender);
                transceiver.stop();
              } catch (err) {
                // A closed connection has nothing left to remove from
                logger.debug("Could not remove a transceiver of a publish that failed", err);
              }
            }
          }
          if (this.publishedStreams.get(mediaStream.id)?.mediaStream === mediaStream) {
            this.publishedStreams.delete(mediaStream.id);
            this.localDtmfSenders.delete(mediaStream.id);
          }
          audioLevelDetector?.stop();
          // Media the SDK captured for this publish has no other owner: the application never got it
          if (constraints) {
            mediaStream.getTracks().forEach((track) => track.stop());
          }
          reject(error);
        },
      });
    });
  }

  // Settles the publish() calls waiting for the recovery (those of streamIds, or all): completed (no
  // error) or failed with error
  private settlePublishesAwaitingRecovery(error?: Error, streamIds?: Set<string>) {
    const waiting = this.publishesAwaitingRecovery.filter((publish) => !streamIds || streamIds.has(publish.streamId));
    this.publishesAwaitingRecovery = this.publishesAwaitingRecovery.filter((publish) => !waiting.includes(publish));
    for (const publish of waiting) {
      if (error) {
        publish.reject(error);
      } else {
        publish.resolve();
      }
    }
  }

  /**
   * Takes back what a publish() whose offer was never sent added under the publish lock: the
   * transceivers it added to pc, its DTMF sender and its publishedStreams entry (or the entry it
   * replaced, for a stream published twice).
   */
  private withdrawUnsentPublish(
    pc: RTCPeerConnection,
    added: RTCRtpTransceiver[],
    mediaStream: MediaStream,
    previous: PublishedStream | undefined,
    hadDtmfSender: boolean,
  ) {
    for (const transceiver of added) {
      try {
        pc.removeTrack(transceiver.sender);
        transceiver.stop();
      } catch (err) {
        // A closed connection has nothing left to remove from
        logger.debug("Could not remove a transceiver of a publish that was not sent", err);
      }
    }
    if (!hadDtmfSender) {
      this.localDtmfSenders.delete(mediaStream.id);
    }
    if (previous) {
      this.publishedStreams.set(mediaStream.id, previous);
    } else {
      this.publishedStreams.delete(mediaStream.id);
    }
  }

  // What recoverSession tells the gateway this device was publishing and receiving. Read as each
  // attempt starts, after dropUnannouncedStreams(), so it lists exactly the call streams the
  // application holds.
  private recoverSessionParams(): RecoverSessionParams {
    return {
      publishStreamIds: [...this.publishedStreams.keys()],
      subscribeStreams: this.remoteStreams.subscribeStreams(),
    };
  }

  /**
   * A call stream first offered during an earlier attempt of this recovery, which then failed, goes
   * with that attempt: the application was never shown it, so it is forgotten with no callback and
   * not presented to the gateway. If the call is still up, the gateway offers it again as new, and
   * it is announced once the recovery completes.
   */
  private dropUnannouncedStreams() {
    for (const streamId of this.recoveryCallbacks.dropAllHeld()) {
      logger.info(`Call stream ${streamId} was new in a failed attempt; it is not presented again`);
      this.remoteStreams.forget(streamId);
      this.activeCallStreamIds.delete(streamId);
    }
  }

  /**
   * The session ended for good without the application asking (the recovery did not succeed, or the
   * gateway closed it). Close the peer connections and tell the application each call stream ended.
   */
  private handleSessionEnded(error: Error) {
    this.endInCallStatsTrace("session ended");
    this.settlePublishesAwaitingRecovery(error);
    this.publishesInProgress.forEach((progress) => {
      if (progress.sessionEnd?.by !== "disconnect") {
        progress.sessionEnd = { by: "end", error };
      }
    });
    this.stopHeartbeatWatchdogs();
    this.closePeer(this.publishingPeerConnection);
    this.closePeer(this.subscribingPeerConnection);
    this.publishingPeerConnection = undefined;
    this.subscribingPeerConnection = undefined;
    this.closeRetainedSubscribingPeers();
    // A call first offered during the failed recovery was never announced, so it gets no end either.
    // Calls that ended during the failed recovery are reported first, then every call still held.
    const { held, ended: endedDuringRecovery } = this.recoveryCallbacks.take();
    const ended = [...endedDuringRecovery, ...this.remoteStreams.endAll()];
    const batch = this.recoveryCallbacks.batch();
    for (const appStream of ended) {
      if (batch.stopped) {
        return;
      }
      if (held.has(appStream.id)) {
        continue;
      }
      logger.debug("onStreamUnavailable", appStream.id);
      // A throwing callback must not skip the other streams or the terminal error that follows
      batch.call("onStreamUnavailable", this.streamUnavailableHandler, {
        mediaTypes: [MediaType.AUDIO],
        mediaStream: appStream,
      });
    }
  }

  // Closes each retained subscribing peer connection none of whose tracks the application's streams hold
  private releaseRetainedSubscribingPeers() {
    for (const pc of [...this.retainedSubscribingPeers]) {
      if (!pc.getReceivers().some((receiver) => this.remoteStreams.holdsTrack(receiver.track))) {
        this.retainedSubscribingPeers.delete(pc);
        this.closePeer(pc);
      }
    }
  }

  // The application's streams are ended or forgotten: nothing needs the retained connections
  private closeRetainedSubscribingPeers() {
    this.retainedSubscribingPeers.forEach((pc) => this.closePeer(pc));
    this.retainedSubscribingPeers.clear();
  }

  private stopHeartbeatWatchdogs() {
    this.heartbeatWatchdogs.forEach((timer) => clearTimeout(timer));
    this.heartbeatWatchdogs.clear();
  }

  // Re-publishes the SDP with iceRestart=true to trigger ICE renegotiation after a connection failure.
  private async retryIceOnFailed(pc: RTCPeerConnection, peerConnectionType: string, shouldRetry: boolean): Promise<void> {
    if (!shouldRetry) {
      return;
    }
    if (peerConnectionType !== PEER_CONNECTION_TYPE_PUBLISH) {
      // The subscribing peer connection never creates its own SDP offer - the gateway always
      // initiates that renegotiation - so there's no client-side offer to re-send with
      // iceRestart=true here. offerPublishSdp() only ever acts on publishingPeerConnection,
      // so calling it here would incorrectly restart the *other* (unfailed) connection.
      logger.warn(`ICE restart on the ${peerConnectionType} peer connection requires the gateway to re-offer; client cannot initiate`);
      return;
    }
    if (pc !== this.publishingPeerConnection) {
      // init() already replaced the publishing connection (e.g. a reconnect ran while this
      // failed pc's loop was still active); it would otherwise send ICE-restart offers on the
      // new, healthy connection instead of the one that actually failed.
      return;
    }

    const ICE_RESTART_TIMEOUT_MS = 30_000;
    const ICE_RESTART_RETRY_INTERVAL_MS = 5_000;
    const startTime = Date.now();

    const retryOffer = async () => {
      try {
        await this.offerPublishSdp(true);
      } catch (err) {
        logger.warn("ICE restart offer failed", err);
      }
    };

    await retryOffer();
    let connectionState = pc.connectionState;
    while (connectionState === CONNECTION_STATE_FAILED) {
      if (Date.now() - startTime >= ICE_RESTART_TIMEOUT_MS) {
        logger.warn("ICE restart timed out");
        break;
      }
      if (pc !== this.publishingPeerConnection) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, ICE_RESTART_RETRY_INTERVAL_MS));
      // Don't block on this, we should try multiple times
      retryOffer();
      connectionState = pc.connectionState;
    }
  }

  private async offerPublishSdp(restartIce: boolean = false, beforeSend?: () => void): Promise<SdpAnswer> {
    if (!this.publishingPeerConnection) {
      throw new BandwidthRtcError("No publishing RTCPeerConnection, cannot offer SDP");
    }

    return this.publishMutex.runExclusive(() => this.negotiatePublishSdp(restartIce, beforeSend));
  }

  // Does the actual createOffer/setLocalDescription/setRemoteDescription dance. Callers are
  // responsible for holding publishMutex - this does not take it itself, so a caller that
  // needs to mutate transceivers (e.g. unpublish's cleanup) can do so under the same lock
  // as the negotiation, instead of racing it.
  // beforeSend runs right before the offer is sent, with no wait in between; a throw stops the send.
  // An application action uses it to send only on the socket it started on (connectionLostSince).
  private async negotiatePublishSdp(restartIce: boolean = false, beforeSend?: () => void, onAnswer?: () => void): Promise<SdpAnswer> {
    const pc = this.publishingPeerConnection!;
    let localSdpOffer: RTCSessionDescriptionInit;
    try {
      localSdpOffer = await this.onPeer(
        pc,
        pc.createOffer({
          offerToReceiveVideo: false,
          offerToReceiveAudio: false,
          iceRestart: restartIce,
        }),
      );
    } catch (err) {
      // Closed before the offer existed: nothing was sent. An application action fails as one whose
      // connection was lost (beforeSend throws that error) rather than with the bare close.
      if (err instanceof PeerClosed) {
        beforeSend?.();
      }
      throw err;
    }

    // Diagnostic only: if an audio m-line is offered without telephone-event, DTMF
    // can never negotiate for this session regardless of how long sendDtmf waits.
    if (localSdpOffer.sdp?.includes("m=audio") && !localSdpOffer.sdp.includes(TELEPHONE_EVENT_MIME_TYPE.split("/")[1])) {
      logger.warn("Publish SDP offer has an audio track but no telephone-event codec; DTMF will not be able to negotiate for this session");
    }

    let publishMetadata = {
      mediaStreams: {},
      dataChannels: {},
    };
    publishMetadata.mediaStreams = Object.fromEntries(new Map([...this.publishedStreams].map(([streamId, stream]) => [streamId, stream.metadata || {}])));
    publishMetadata.dataChannels = Object.fromEntries(
      new Map(
        [...this.publishedDataChannels].map(([label, dataChannel]) => [
          label,
          {
            label: dataChannel.label,
            streamId: dataChannel.id,
          },
        ]),
      ),
    );
    logger.debug("publish metadata", publishMetadata);
    beforeSend?.();
    const remoteSdpAnswer = await this.signaling.offerSdp(PEER_CONNECTION_TYPE_PUBLISH, localSdpOffer.sdp!);
    onAnswer?.();

    await this.onPeer(pc, pc.setLocalDescription(localSdpOffer));
    logger.debug("remoteSdpAnswer", remoteSdpAnswer);
    await this.onPeer(
      pc,
      pc.setRemoteDescription({
        type: "answer",
        sdp: remoteSdpAnswer.sdpAnswer,
      }),
    );

    return remoteSdpAnswer;
  }

  private async handleReady(readyMetadata: ReadyMetadata): Promise<void> {
    callApp("onReady", this.readyHandler, readyMetadata);
  }

  // Routes a gateway sdpOffer notification by peerType: "publish" is a gateway-initiated ICE
  // restart on the publishing connection; anything else (including missing peerType, for older
  // gateways) is the existing subscribe renegotiation.
  private async handleSdpOffer(offer: SubscribeSdpOffer): Promise<void> {
    this.offersInProgress++;
    try {
      // An offer for connections still being built is applied once they are installed
      const socketId = this.signaling.socketId;
      await this.peersInstalled;
      if (this.signaling.socketId !== socketId) {
        logger.info("SDP offer dropped: the socket it came on is no longer the session's");
        return;
      }
      if (offer.peerType === PEER_CONNECTION_TYPE_PUBLISH) {
        await this.handlePublishSdpOffer(offer, socketId);
      } else {
        await this.handleSubscribeSdpOffer(offer, socketId);
      }
    } finally {
      this.offersInProgress--;
      // A recovery whose peers connected while this offer was in progress completes now
      this.completeRecoveryIfConnected();
    }
  }

  // A gateway-initiated ICE restart on the publishing connection (see handleSdpOffer). Runs
  // under publishMutex so it can't interleave with the SDK's own offerPublishSdp negotiations.
  private async handlePublishSdpOffer(offer: SubscribeSdpOffer, socketId: number): Promise<void> {
    try {
      await this.publishMutex.runExclusive(async () => {
        logger.info("Received publish SDP offer", offer);
        logger.debug("Current publish SDP revision", this.publishingPeerConnectionSdpRevision);
        if (offer.sdpRevision <= this.publishingPeerConnectionSdpRevision) {
          logger.debug(
            `Revision on publish SDP offer (${offer.sdpRevision}) is less than current revision (${this.publishingPeerConnectionSdpRevision}), ignoring`,
          );
          return;
        }

        const pc = this.publishingPeerConnection;
        if (!pc) {
          throw new BandwidthRtcError("No publishing RTCPeerConnection, cannot handle SDP offer");
        }

        await this.onPeer(
          pc,
          pc.setRemoteDescription({
            type: "offer",
            sdp: offer.sdpOffer,
          }),
        );

        let localSdpAnswer = await this.onPeer(pc, pc.createAnswer());
        if (!localSdpAnswer.sdp) {
          throw new BandwidthRtcError(`RTCPeerConnection.createAnswer returned ${JSON.stringify(localSdpAnswer)}`);
        }

        await this.onPeer(pc, pc.setLocalDescription(localSdpAnswer));
        if (this.answerIsStale(socketId)) {
          return;
        }
        await this.signaling.answerSdp(localSdpAnswer.sdp, PEER_CONNECTION_TYPE_PUBLISH);

        this.publishingPeerConnectionSdpRevision = offer.sdpRevision;
        logger.debug(`set current publish SDP revision to ${this.publishingPeerConnectionSdpRevision}`);
      });
    } catch (err) {
      // A failed ICE-restart answer leaves publish media down, unlike a dropped subscribe
      // renegotiation, so this warrants more than debug-level logging.
      logger.warn("error in handlePublishSdpOffer", err);
    }
  }

  /**
   * The socket a gateway offer came on is gone: the connection was lost (or the application
   * disconnected) while the SDK applied the offer. Its answer is dropped, like an offer found stale
   * at the gate: the gateway on a recovery's socket takes nothing but the recovery's own requests
   * before its recoverSession answer, and the rebuild answers the offers that socket brings.
   */
  private answerIsStale(socketId: number): boolean {
    if (this.signaling.socketId === socketId) {
      return false;
    }
    logger.info("SDP answer dropped: the socket its offer came on is no longer the session's");
    return true;
  }

  private async handleSubscribeSdpOffer(subscribeSdpOffer: SubscribeSdpOffer, socketId: number): Promise<void> {
    try {
      await this.subscribeMutex.runExclusive(async () => {
        logger.info("Received SDP offer", subscribeSdpOffer);
        logger.debug("Current SDP revision", this.subscribingPeerConnectionSdpRevision);
        if (subscribeSdpOffer.sdpRevision <= this.subscribingPeerConnectionSdpRevision) {
          logger.debug(
            `Revision on SDP offer (${subscribeSdpOffer.sdpRevision}) is less than current revision (${this.subscribingPeerConnectionSdpRevision}), ignoring`,
          );
          return;
        }

        const remoteSdpOffer = subscribeSdpOffer.sdpOffer;

        // The offer is applied to the connection it was meant for, even if a rebuild installs
        // another one while it is being applied
        const pc = this.subscribingPeerConnection;
        if (!pc) {
          throw new BandwidthRtcError("No subscribing RTCPeerConnection, cannot handle SDP offer");
        }

        // Stash per-track caller identity before applying the offer: setRemoteDescription
        // can fire ontrack synchronously, and the handler looks the metadata up by track id.
        this.stashCallDetails(subscribeSdpOffer);
        this.offeredSubscribeTracks = offeredTracksByMid(remoteSdpOffer);

        await this.stashPreRenegotiationCallStats();

        await this.onPeer(
          pc,
          pc.setRemoteDescription({
            type: "offer",
            sdp: remoteSdpOffer,
          }),
        );

        let localSdpAnswer = await this.onPeer(pc, pc.createAnswer());
        if (!localSdpAnswer.sdp) {
          throw new BandwidthRtcError(`RTCPeerConnection.createAnswer returned ${JSON.stringify(localSdpAnswer)}`);
        }

        await this.onPeer(pc, pc.setLocalDescription(localSdpAnswer));
        if (this.answerIsStale(socketId)) {
          return;
        }
        await this.signaling.answerSdp(localSdpAnswer.sdp, PEER_CONNECTION_TYPE_SUBSCRIBE);

        // A re-offer, including a gateway ICE restart, normally keeps each receiver's track. If it
        // delivered a new track for a stream the application holds, the facade rewired it. During
        // a recovery that is reported when the recovery completes.
        if (!this.signaling.isRebuilding) {
          this.reportRewiredStreams(this.remoteStreams.takeRewired());
        }

        this.subscribingPeerConnectionSdpRevision = subscribeSdpOffer.sdpRevision;
        logger.debug(`set current SDP revision to ${this.subscribingPeerConnectionSdpRevision}`);
      });
    } catch (err) {
      // TODO: emit this as an error from an EventEmitter
      logger.debug("error in handleSubscribeSdpOffer", err);
    }
  }

  /**
   * Builds the peer connections from the gateway's offers. isReconnect: the session came back
   * on a new socket, so published streams are re-published. isRecovery: it is the same session,
   * recovered, so call streams the application holds continue in the same stream objects.
   */
  public async init(setMediaPreferencesResponse: SetMediaPreferencesWebRtcResponse, isReconnect: boolean = false, isRecovery: boolean = false) {
    this.buildingPeers = true;
    // The socket these offers came on. The build is for that socket only and stops if it goes.
    const socketId = this.signaling.socketId;
    let installed: () => void = () => undefined;
    this.peersInstalled = new Promise<void>((resolve) => (installed = resolve));
    try {
      await this.initMutex.runExclusive(() => this.doInit(setMediaPreferencesResponse, isReconnect, isRecovery, socketId, installed));
    } catch (err) {
      if (err instanceof PeerBuildAbandoned) {
        // Whatever replaced or ended the socket decides what happens next
        logger.info("Peer connection build stopped: its socket is no longer the session's");
        return;
      }
      if (isRecovery) {
        // Not a complete recovery: a failed attempt of the same recovery
        logger.error("Rebuilding the peer connections after a recovery failed", err);
        this.signaling.reportConnectionLost(`rebuilding the peer connections failed: ${err}`);
        return;
      }
      // The setup was answered, but its offers could not be applied or answered, with no loss and no
      // close: the session cannot be used. It ends here, with one error for connect() and onError.
      // (This runs as a signaling event listener, so a rethrow would reach nobody.)
      logger.error("Building the peer connections from the setup answer failed", err);
      this.stopHeartbeatWatchdogs();
      this.closePeer(this.publishingPeerConnection);
      this.closePeer(this.subscribingPeerConnection);
      this.publishingPeerConnection = undefined;
      this.subscribingPeerConnection = undefined;
      this.signaling.setupFailed((err as any)?.message ?? `${err}`);
    } finally {
      this.buildingPeers = false;
      installed();
    }
    if (isRecovery) {
      // The recovery completes, and waiting actions run, once both new peers are connected
      this.completeRecoveryIfConnected();
    }
  }

  /**
   * A recovery is complete when both of its new peer connections are connected and no gateway offer
   * is waiting or being applied. Checked when the rebuild finishes, whenever a peer connects and
   * whenever an offer is done; a loss before then is a failed attempt of the same recovery.
   */
  private completeRecoveryIfConnected() {
    if (!this.signaling.isRebuilding || this.buildingPeers || this.offersInProgress > 0) {
      return;
    }
    const peers = [this.publishingPeerConnection, this.subscribingPeerConnection];
    if (!peers.every((pc) => pc?.connectionState === CONNECTION_STATE_CONNECTED)) {
      return;
    }
    this.signaling.recoveryComplete();
    // The rebuild has re-published every stream still published, those of publish() calls whose
    // answer was lost with the connection included
    this.settlePublishesAwaitingRecovery();
    // Only now does the application hear about its streams: those the gateway brought back were
    // rewired into the objects it holds, the others ended during the outage
    const { rewired, lost } = this.remoteStreams.completeRebuild();
    // A call first offered during this recovery is announced last, as new; it is neither ended nor
    // recovered for the application, which has not heard of it yet
    const { held, ended: endedDuringRecovery, error: republishError } = this.recoveryCallbacks.take();
    // Streams that ended while the session was being recovered, then those that did not come back
    const ended = [...endedDuringRecovery, ...lost];
    const batch = this.recoveryCallbacks.batch();
    for (const appStream of ended) {
      if (batch.stopped) {
        return;
      }
      if (held.has(appStream.id)) {
        logger.info(`Call stream ${appStream.id} ended during the outage before it was announced`);
        continue;
      }
      logger.info(`Call stream ${appStream.id} ended during the outage`);
      batch.call("onStreamUnavailable", this.streamUnavailableHandler, {
        mediaTypes: [MediaType.AUDIO],
        mediaStream: appStream,
      });
    }
    if (batch.stopped) {
      return;
    }
    // The lost streams are forgotten, so the old connection that still fed them can close
    this.releaseRetainedSubscribingPeers();
    this.reportRewiredStreams(
      rewired.filter(({ appStream }) => !held.has(appStream.id)),
      batch,
    );
    if (batch.stopped) {
      return;
    }
    batch.call("onReconnected", this.reconnectedHandler);
    // The session is back, so an action the application makes from inside an announcement is sent
    for (const [streamId, announcement] of held) {
      if (batch.stopped) {
        return;
      }
      if (!this.remoteStreams.holdsStream(streamId)) {
        continue;
      }
      logger.debug("onStreamAvailable", streamId);
      batch.call("onStreamAvailable", this.streamAvailableHandler, announcement);
    }
    // Last, a stream the rebuild could not re-publish: the session is back, and this stream was not restored
    if (republishError && !batch.stopped) {
      this.handleError(republishError);
    }
  }

  private async doInit(
    setMediaPreferencesResponse: SetMediaPreferencesWebRtcResponse,
    isReconnect: boolean = false,
    isRecovery: boolean = false,
    socketId: number = this.signaling.socketId,
    installed: () => void = () => undefined,
  ) {
    // Waiting for the mutex, the build may already belong to a socket that is gone
    this.assertSocketCurrent(socketId);
    // The publishing connection this build creates; closed if the build is abandoned before it is kept
    const abandonedWith: RTCPeerConnection[] = [];
    try {
      await this.buildPeers(setMediaPreferencesResponse, isReconnect, isRecovery, socketId, abandonedWith, installed);
    } catch (err) {
      // A call that failed because its socket went away is the same as finding the socket gone
      if (err instanceof PeerBuildAbandoned || this.signaling.socketId !== socketId) {
        abandonedWith.filter((pc) => pc !== this.publishingPeerConnection).forEach((pc) => this.closePeer(pc));
        throw err instanceof PeerBuildAbandoned ? err : new PeerBuildAbandoned(`The socket this peer connection build was for is gone: ${err}`);
      }
      throw err;
    }
  }

  private async buildPeers(
    setMediaPreferencesResponse: SetMediaPreferencesWebRtcResponse,
    isReconnect: boolean,
    isRecovery: boolean,
    socketId: number,
    abandonedWith: RTCPeerConnection[],
    installed: () => void,
  ) {
    // The subscribing peer connection and streamTracks are rebuilt below, so the old call streams never
    // fire onremovetrack. End their trace now, while the old peer connections can still be read.
    this.endInCallStatsTrace(isRecovery ? "recovery" : "reconnect");
    // Their heartbeat channels close with them
    this.stopHeartbeatWatchdogs();

    if (isReconnect) {
      // The signaling websocket reconnected (e.g. a gateway-initiated 1001 that expects the
      // same endpoint to keep going, not a fresh connect()). The subscribing side's SDP
      // revision counter and pending track metadata are scoped to the peer connection torn
      // down below, so they must reset alongside it. republishStreams() (at the end of this
      // method) rebuilds the publish side, including re-adding every currently published
      // stream so the far end keeps receiving media instead of silence.
      logger.info("Signaling reconnected; rebuilding peer connections and re-publishing existing streams");
      this.subscribingPeerConnectionSdpRevision = 0;
      this.subscribeTrackMetadata.clear();
      this.subscribeStreamMetadata.clear();
    }
    // The subscribe offer of this answer can carry the details of calls it offers: a call that came
    // in while the session was being recovered, or one waiting at the first connect
    this.stashCallDetails(setMediaPreferencesResponse.subscribeSdpOffer);
    this.offeredSubscribeTracks = offeredTracksByMid(setMediaPreferencesResponse.subscribeSdpOffer?.sdpOffer);

    const publishOnTrackHandler = (event: RTCTrackEvent) => {
      logger.debug("publish ontrack event", event);
    };
    // Every init() builds a new gateway-side publishing connection whose ICE-restart revision
    // counter starts at 0, not only on reconnect, so this resets unconditionally.
    this.publishingPeerConnectionSdpRevision = 0;
    // A reconnect re-runs init() against a fresh offer; the previous peer connection (if any)
    // is already dead on the far end, but nothing local closes it, so it leaks otherwise.
    this.closePeer(this.publishingPeerConnection);
    this.publishingPeerConnection = undefined;
    const publishing = await this.setupPeerConnection(
      PEER_CONNECTION_TYPE_PUBLISH,
      publishOnTrackHandler,
      setMediaPreferencesResponse.publishSdpOffer.sdpOffer,
      socketId,
      (pc) => abandonedWith.push(pc),
    );
    this.assertSocketCurrent(socketId);
    this.publishingPeerConnection = publishing;

    // The call streams of this build's subscribing connection, each with the tracks it still has
    const streamTracks: Map<MediaStream, Set<MediaStreamTrack>> = new Map();
    const subscriptionOnTrackHandler = (event: RTCTrackEvent) => this.onSubscribeTrack(event, streamTracks);
    if (isRecovery) {
      this.remoteStreams.beginRebuild();
    }
    // The old connection closes only once the application's streams no longer hold its tracks, that
    // is once the new connection has delivered them. If the new one cannot be set up, whichever of
    // the two feeds the application's streams stays open until a later build replaces it.
    if (this.subscribingPeerConnection) {
      this.retainedSubscribingPeers.add(this.subscribingPeerConnection);
      this.subscribingPeerConnection = undefined;
    }
    try {
      const subscribing = await this.setupPeerConnection(
        PEER_CONNECTION_TYPE_SUBSCRIBE,
        subscriptionOnTrackHandler,
        setMediaPreferencesResponse.subscribeSdpOffer.sdpOffer,
        socketId,
        (pc) => this.retainedSubscribingPeers.add(pc),
      );
      this.assertSocketCurrent(socketId);
      this.retainedSubscribingPeers.delete(subscribing);
      this.subscribingPeerConnection = subscribing;
      // Both new connections are in place: gateway offers that waited for them can be applied
      installed();
    } finally {
      this.releaseRetainedSubscribingPeers();
    }

    if (isReconnect) {
      await this.republishStreams(socketId);
    }
  }

  /**
   * ontrack of a subscribing peer connection: a call stream is available. A stream the application
   * already holds had its new track rewired into it (reported by onStreamRecovered once the offer is
   * applied); a new one is announced with onStreamAvailable, or, during a recovery, held until the
   * recovery completes. streamTracks belongs to the build that created the connection.
   */
  private onSubscribeTrack(event: RTCTrackEvent, streamTracks: Map<MediaStream, Set<MediaStreamTrack>>) {
    logger.debug("ontrack", event);
    const track: MediaStreamTrack = event.track;

    track.onmute = (event) => {
      logger.debug("onmute", event.target);
    };

    track.onunmute = (event) => {
      logger.debug("onunmute", event.target);
    };

    track.onended = (event) => {
      logger.debug("onended", event.target);
    };

    for (let stream of event.streams) {
      logger.debug("Stream");

      const availableTracks = streamTracks.get(stream) ?? new Set<MediaStreamTrack>();
      streamTracks.set(stream, availableTracks);
      availableTracks.add(track);

      stream.onremovetrack = (removeEvent) => this.onSubscribeTrackRemoved(removeEvent, stream, availableTracks, streamTracks);
    }

    // The gateway adds a fresh subscribe track per call and rides that call's
    // caller identity on the same offer, keyed by track id. ontrack firing means
    // the offer gained an active m-section — the stream is now available.
    const stream = event.streams[0];
    if (!stream) {
      logger.debug("ontrack fired with no associated stream, not firing onStreamAvailable");
      return;
    }
    const { isNew } = this.remoteStreams.present(stream, track, event.transceiver?.mid);
    if (!isNew) {
      // A stream the application already holds: its new track was rewired into that same object,
      // and onStreamRecovered reports it once the offer is applied. No second onStreamAvailable.
      const wasIdle = this.activeCallStreamIds.size === 0;
      this.activeCallStreamIds.add(stream.id);
      if (wasIdle) {
        this.startInCallStatsTrace();
      }
      return;
    }
    const metadata = this.takeTrackMetadata(stream, track, event.transceiver?.mid);
    const wasIdle = this.activeCallStreamIds.size === 0;
    this.activeCallStreamIds.add(stream.id);
    if (wasIdle) {
      this.startInCallStatsTrace();
    }
    const announcement: RtcStream = {
      mediaTypes: [MediaType.AUDIO],
      mediaStream: stream,
      from: metadata?.from,
      fromType: metadata?.fromType,
      // Gateways deployed before the field was always written leave it out when it is false
      autoAccepted: metadata?.autoAccepted ?? false,
      tags: metadata?.tags,
    };
    if (this.signaling.isRecovering) {
      // The offer is applied and answered now; only the announcement waits for the recovery to complete
      logger.debug("onStreamAvailable held until the recovery completes", stream.id, metadata);
      this.recoveryCallbacks.hold(stream.id, announcement);
      return;
    }
    logger.debug("onStreamAvailable", stream.id, metadata);
    callApp("onStreamAvailable", this.streamAvailableHandler, announcement);
  }

  /**
   * onremovetrack of a call stream on a subscribing peer connection. Once the stream has no track
   * left the call has ended: onStreamUnavailable, or, during a recovery, reported with the
   * recovery's outcome; a call whose announcement is still held is dropped instead.
   */
  private onSubscribeTrackRemoved(
    event: MediaStreamTrackEvent,
    stream: MediaStream,
    availableTracks: Set<MediaStreamTrack>,
    streamTracks: Map<MediaStream, Set<MediaStreamTrack>>,
  ) {
    logger.debug("onremovetrack", event);
    let removedTrack = event.track;
    let deleteResult = availableTracks.delete(removedTrack);
    if (!deleteResult) {
      return;
    }
    if (availableTracks.size !== 0) {
      logger.debug("Waiting on tracks to end", availableTracks);
      return;
    }
    // The gateway removed this call's subscribe track and re-offered, so the
    // m-section went inactive: the stream is unavailable. Each call uses a
    // unique stream, so clean up its entry as we fire.
    streamTracks.delete(stream);
    // After a recovery the application holds the original stream object, not this one
    const appStream = this.remoteStreams.ended(stream, removedTrack);
    if (!appStream) {
      return;
    }
    if (this.activeCallStreamIds.delete(stream.id) && this.activeCallStreamIds.size === 0) {
      this.endInCallStatsTrace(CALL_ENDED_REASON);
    }
    if (this.recoveryCallbacks.dropHeld(appStream.id)) {
      logger.info(`Call stream ${appStream.id} ended before the recovery completed; it is not announced`);
      return;
    }
    if (this.signaling.isRecovering) {
      // A call the application holds ended while the session is being recovered, for example
      // one the recovery brought back and the next offer then removed: it is reported with the
      // rest of the recovery's outcome, at its completion or at the session's terminal end
      logger.info(`Call stream ${appStream.id} ended during the recovery`);
      this.recoveryCallbacks.streamEnded(appStream);
      return;
    }
    logger.debug("onStreamUnavailable", stream.id);
    callApp("onStreamUnavailable", this.streamUnavailableHandler, {
      mediaTypes: [MediaType.AUDIO],
      mediaStream: appStream,
    });
  }

  // onStreamRecovered for each stream whose tracks the facade swapped, once per swap. batch: the
  // recovery's completion batch these reports belong to; without one (a re-offer outside a recovery)
  // they are a batch of their own. Either way a throwing callback does not skip the other streams, and
  // the reports stop once the application calls disconnect() from inside one.
  private reportRewiredStreams(rewired: { appStream: MediaStream; trackIds: { [oldTrackId: string]: string } }[], batch?: CallbackBatch) {
    const guard = batch ?? this.recoveryCallbacks.batch();
    for (const { appStream, trackIds } of rewired) {
      if (guard.stopped) {
        return;
      }
      logger.info(`Call stream ${appStream.id} rewired to new tracks`, trackIds);
      const event = { streamId: appStream.id, mediaStream: appStream, trackIds };
      guard.call("onStreamRecovered", this.streamRecoveredHandler, event);
    }
  }

  /**
   * Re-attach every previously published stream to the new publishing peer connection.
   *
   * Only called from doInit's isReconnect branch: the websocket re-opened and
   * re-emitted "init", and the peer connection built above is trackless - without
   * this the session comes back fully connected but silent, and the gateway never
   * sees media so the endpoint stays ineligible for calls.
   *
   * init() is driven by a signaling event, so a throw here would only become an
   * unhandled rejection. Report it to the application instead: the session is up
   * but cannot publish, and only the application can decide what to do about that.
   * The one exception: when socketId's socket is gone, the build was abandoned, and
   * PeerBuildAbandoned is thrown for doInit() to handle, with nothing reported.
   */
  private async republishStreams(socketId?: number): Promise<void> {
    if (this.publishedStreams.size === 0) {
      return;
    }

    // Streams that were not re-published: a publish() waiting for the recovery fails with this error
    const failedIds = new Set<string>();
    try {
      // The publishing peer connection built by init() moments ago is still negotiating ICE;
      // the gateway rejects an offer with "peer not ready for sdp offers" until its own side
      // of that connection reaches connected. publish() gets away without this wait because an
      // application always calls it well after connect() resolves, but a reconnect's republish
      // has no such delay - it runs immediately inside init(), so it has to wait explicitly.
      await this.waitForPublishConnected();

      // The senders these were taken from belong to the closed peer connection.
      this.localDtmfSenders.clear();

      // Each stream is reacquired/attached independently: one stream's getUserMedia
      // rejection (an unplugged device, a revoked permission) must not prevent every
      // other stream from being attached, nor skip the renegotiation entirely.
      const reacquireErrors: unknown[] = [];
      let attachedCount = 0;
      const attachedIds: string[] = [];
      for (const publishedStream of [...this.publishedStreams.values()]) {
        // An unpublish() can race this loop: it may have already removed the stream (and
        // stopped its tracks) before we get to it, or while reacquireEndedTracks' getUserMedia
        // below is pending.
        if (!this.publishedStreams.has(publishedStream.mediaStream.id)) {
          continue;
        }
        try {
          await this.reacquireEndedTracks(publishedStream);
          if (!this.publishedStreams.has(publishedStream.mediaStream.id)) {
            // Unpublished while getUserMedia was pending - the freshly acquired tracks are
            // live and would otherwise leak, but the stream itself must not be re-attached.
            publishedStream.mediaStream.getTracks().forEach((track) => track.stop());
            continue;
          }
          this.addStreamToPublishingPeerConnection(publishedStream.mediaStream, publishedStream.codecPreferences);
          attachedCount++;
          attachedIds.push(publishedStream.mediaStream.id);
        } catch (err) {
          logger.error(`Failed to reacquire ended tracks for stream ${publishedStream.mediaStream.id}`, err);
          reacquireErrors.push(err);
          failedIds.add(publishedStream.mediaStream.id);
        }
      }

      // One renegotiation covers every re-attached stream. Skip it entirely if nothing
      // was actually attached - there is nothing to renegotiate.
      if (attachedCount > 0) {
        // Sent only on this build's socket: a loss during the waits above has made it some later
        // attempt's, which takes nothing but that attempt's own requests
        try {
          await this.offerPublishSdp(false, socketId !== undefined ? () => this.assertSocketCurrent(socketId) : undefined);
        } catch (err) {
          attachedIds.forEach((id) => failedIds.add(id));
          throw err;
        }
      }

      if (reacquireErrors.length > 0) {
        throw new BandwidthRtcError(`Failed to reacquire tracks for ${reacquireErrors.length} stream(s): ${reacquireErrors.join(", ")}`);
      }
    } catch (err) {
      if (socketId !== undefined && this.signaling.socketId !== socketId) {
        // The socket went away (the application disconnected, or the connection was lost again):
        // the offer was abandoned with the build, which is not a publish failure to report
        throw new PeerBuildAbandoned(`Re-publishing stopped: its socket is gone: ${err}`);
      }
      logger.error("Failed to republish streams after reconnect", err);
      // The session stays up: this error is not terminal
      const error = new BandwidthRtcError(`Failed to republish streams after reconnect: ${err}`, {
        code: BandwidthRtcErrorCode.REPUBLISH_FAILED,
        terminal: false,
      });
      // Before anything was attached (the publish peer never connected) no stream was re-published
      this.settlePublishesAwaitingRecovery(error, failedIds.size > 0 ? failedIds : undefined);
      if (this.signaling.isRebuilding) {
        // The application hears of it at the end of the recovery's completion batch, after onReconnected
        this.recoveryCallbacks.holdError(error);
      } else {
        this.handleError(error);
      }
    }
  }

  /**
   * Poll until the publish peer connection reaches "connected", or throw after the timeout.
   * "failed"/"closed" are unrecoverable - bail immediately instead of waiting out the full
   * timeout for a peer connection that will never reach "connected".
   */
  private async waitForPublishConnected(): Promise<void> {
    const pc = this.publishingPeerConnection;
    if (!pc) {
      throw new BandwidthRtcError("No publishing RTCPeerConnection, cannot republish streams");
    }

    const startTime = Date.now();
    while (pc.connectionState !== CONNECTION_STATE_CONNECTED) {
      if (pc.connectionState === CONNECTION_STATE_FAILED || pc.connectionState === CONNECTION_STATE_CLOSED) {
        throw new BandwidthRtcError(`Publish peer connection reached unrecoverable state "${pc.connectionState}"`);
      }
      if (Date.now() - startTime >= PUBLISH_ICE_CONNECT_TIMEOUT_MS) {
        throw new BandwidthRtcError(
          `Publish peer connection did not reach "connected" within ${PUBLISH_ICE_CONNECT_TIMEOUT_MS}ms (state: ${pc.connectionState})`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, PUBLISH_ICE_CONNECT_POLL_INTERVAL_MS));
    }
  }

  /**
   * Replace any track of a published stream that ended while the websocket was down
   * (device unplugged, OS revoked the mic, the browser released it).
   *
   * An ended track can still be attached to a peer connection and will produce a
   * perfectly valid-looking SDP offer, but its sender never emits RTP - so the far
   * end never sees media, which is indistinguishable from never having republished
   * at all. Re-acquire instead, and swap the fresh tracks into the same MediaStream
   * so the object the application already holds stays valid.
   */
  private async reacquireEndedTracks(publishedStream: PublishedStream): Promise<void> {
    const mediaStream = publishedStream.mediaStream;
    const endedTracks = mediaStream.getTracks().filter((track) => track.readyState === TRACK_STATE_ENDED);
    if (endedTracks.length === 0) {
      return;
    }

    // Re-acquire only the kinds that actually ended - a healthy track of the other kind
    // (e.g. video still fine, only the mic dropped) is left attached rather than replaced.
    // Reuse the application's original per-kind constraints (device id, resolution, etc.)
    // where available, falling back to a bare boolean.
    const storedConstraints = publishedStream.constraints;
    const constraints: MediaStreamConstraints = {};
    if (endedTracks.some((track) => track.kind === TRACK_KIND_AUDIO)) {
      constraints.audio = storedConstraints?.audio ?? true;
    }
    if (endedTracks.some((track) => track.kind === TRACK_KIND_VIDEO)) {
      constraints.video = storedConstraints?.video ?? true;
    }
    logger.info(`Re-acquiring ended tracks for stream ${mediaStream.id}`, constraints);

    const replacement = await navigator.mediaDevices.getUserMedia(constraints);
    for (const track of endedTracks) {
      const freshTrack = replacement.getTracks().find((t) => t.kind === track.kind);
      // Carry over mute state: a fresh getUserMedia track always starts enabled, which would
      // silently undo a setMicEnabled(false)/setCameraEnabled(false) the application made
      // before the track ended.
      if (freshTrack) {
        freshTrack.enabled = track.enabled;
      }
      track.stop();
      mediaStream.removeTrack(track);
    }
    for (const track of replacement.getTracks()) {
      mediaStream.addTrack(track);
    }
  }

  private handleError(error: Error): void {
    if (this.errorHandler) {
      try {
        this.errorHandler(error);
      } catch (err) {
        logger.error("onError handler threw", err);
      }
    } else {
      logger.error("Unhandled SDK error (no onError handler registered)", error);
    }
  }

  /**
   * The details the gateway sent for the call ontrack reports, taken out of the pending ones.
   * 1. streamMetadata under the stream id, from gateways that send it: the stream id names this call
   *    alone.
   * 2. trackMetadata under the id of the track the gateway offers, which the offer's a=msid for this
   *    m-section gives.
   * 3. trackMetadata under the receiver's own track id. It is that same id unless the browser reused
   *    the receiver of an earlier call, which keeps the earlier id, so it comes last: a stale entry
   *    under it would be the earlier call's.
   * Every entry that names this call is cleared, so nothing of it stays pending.
   */
  private takeTrackMetadata(stream: MediaStream, track: MediaStreamTrack, mid: string | null | undefined): TrackMetadata | undefined {
    const offered = mid != null ? this.offeredSubscribeTracks.get(mid) : undefined;
    const trackKeys = [offered?.streamId === stream.id ? offered.trackId : undefined, track.id].filter((key): key is string => key !== undefined);
    const trackKey = trackKeys.find((candidate) => this.subscribeTrackMetadata.has(candidate));
    const metadata = this.subscribeStreamMetadata.get(stream.id) ?? (trackKey !== undefined ? this.subscribeTrackMetadata.get(trackKey) : undefined);
    this.subscribeStreamMetadata.delete(stream.id);
    if (metadata) {
      trackKeys.forEach((candidate) => this.subscribeTrackMetadata.delete(candidate));
    }
    return metadata;
  }

  /**
   * Waits for a step on pc, or until the SDK closes pc, whichever comes first; then it fails with
   * PeerClosed. A step in flight when its connection is closed is never settled by the browser, and
   * the offer handlers and negotiations wait under a lock: without this, a disconnect(), a session
   * end or a rebuild that closes the connection would leave the lock held for every later offer
   * and publish on this instance. The bound is the connection's own end, not a timer.
   */
  private onPeer<T>(pc: RTCPeerConnection, step: Promise<T>): Promise<T> {
    return Promise.race([step, this.peerClosedSignal(pc).closed]);
  }

  private peerClosedSignal(pc: RTCPeerConnection) {
    let signal = this.peerClosedSignals.get(pc);
    if (!signal) {
      let close: () => void = () => undefined;
      const closed = new Promise<never>((_, reject) => (close = () => reject(new PeerClosed("The peer connection was closed"))));
      // Only ever observed through onPeer's race; never an unhandled rejection on its own
      closed.catch(() => undefined);
      signal = { closed, close };
      this.peerClosedSignals.set(pc, signal);
    }
    return signal;
  }

  // The SDK closes its peer connections only here, so every step waiting on one through onPeer ends
  private closePeer(pc?: RTCPeerConnection) {
    if (!pc) {
      return;
    }
    pc.close();
    this.peerClosedSignal(pc).close();
  }

  // Throws PeerBuildAbandoned when the socket a build was started for is no longer the session's
  private assertSocketCurrent(socketId: number) {
    if (this.signaling.socketId !== socketId) {
      throw new PeerBuildAbandoned("The socket this peer connection build was for is gone");
    }
  }

  // Keeps the caller details a subscribe offer carries until ontrack announces the call they belong to
  private stashCallDetails(offer: CallDetailsByOffer | undefined) {
    for (const [trackId, metadata] of Object.entries(offer?.trackMetadata ?? {})) {
      this.subscribeTrackMetadata.set(trackId, metadata);
    }
    for (const [streamId, metadata] of Object.entries(offer?.streamMetadata ?? {})) {
      this.subscribeStreamMetadata.set(streamId, metadata);
    }
  }

  /**
   * Creates a peer connection and applies the gateway's initial offer. socketId: the answer is
   * sent only while that socket is still the session's, never to a socket that replaced it.
   * onCreated receives the connection as soon as it exists, so a caller can account for it even
   * when applying the offer fails.
   */
  private async setupPeerConnection(
    peerConnectionType: string,
    onTrack: { (event: RTCTrackEvent): void },
    initialSdpOffer?: string,
    socketId?: number,
    onCreated?: (pc: RTCPeerConnection) => void,
  ): Promise<RTCPeerConnection> {
    logger.debug("Setting up RTCPeerConnection");
    const peerConnection = this.createPeerConnection();
    onCreated?.(peerConnection);
    this.setupNewPeerConnection(peerConnection, onTrack);
    peerConnection.onconnectionstatechange = async (event: Event) => {
      try {
        const pc = event.target as RTCPeerConnection;
        const connectionState = pc.connectionState;
        logger.debug("onconnectionstatechange", connectionState, pc);
        if (connectionState === CONNECTION_STATE_CONNECTED) {
          this.completeRecoveryIfConnected();
        } else if (connectionState === CONNECTION_STATE_DISCONNECTED) {
          logger.warn("Peer disconnected, connection may be reestablished");
        } else if (connectionState === CONNECTION_STATE_FAILED) {
          logger.warn("Connection failed, ICE restart required");
          await this.retryIceOnFailed(pc, peerConnectionType, RETRY_ICE_ON_FAILED);
          // A failed peer connection is a lost session: recover it on new peers
          if (pc === this.publishingPeerConnection || pc === this.subscribingPeerConnection) {
            this.signaling.reportConnectionLost(`${peerConnectionType} peer connection failed`);
          }
        }
      } catch (err) {
        logger.warn("onconnectionstatechange error", err);
      }
    };
    logger.debug("Initial SDP offer", initialSdpOffer);
    if (initialSdpOffer != undefined) {
      logger.debug("Setting initial SDP offer", initialSdpOffer);
      await this.onPeer(
        peerConnection,
        peerConnection.setRemoteDescription({
          type: "offer",
          sdp: initialSdpOffer,
        }),
      );
      let answerSdp = await this.onPeer(peerConnection, peerConnection.createAnswer());
      logger.debug("Creating initial SDP answer", answerSdp);
      await this.onPeer(peerConnection, peerConnection.setLocalDescription(answerSdp));
      if (socketId !== undefined) {
        this.assertSocketCurrent(socketId);
      }
      await this.signaling.answerSdp(answerSdp.sdp!, peerConnectionType);
    }

    return peerConnection;
  }

  private setupNewPeerConnection(peerConnection: RTCPeerConnection, onTrack: { (event: RTCTrackEvent): void }): void {
    peerConnection.ondatachannel = (event) => {
      logger.debug("ondatachannel", event);
      logger.debug("datachannel label", event.channel.label);
      const dataChannel: RTCDataChannel = event.channel;
      if (dataChannel.label === HEARTBEAT_DATA_CHANNEL_LABEL) {
        logger.info("Heartbeat Data Channel opened", dataChannel);
        dataChannel.onmessage = (event) => {
          logger.debug("Heartbeat Data Channel message", event.data);
          if (event.data == HEARTBEAT_PING) {
            this.resetHeartbeatWatchdog(peerConnection, dataChannel);
          }
          if (event.data == HEARTBEAT_PING && dataChannel.readyState === DATA_CHANNEL_STATE_OPEN) {
            logger.debug("Received PING, sending PONG");
            dataChannel.send(HEARTBEAT_PONG);
          }
        };
      } else if (dataChannel.label === DIAGNOSTICS_DATA_CHANNEL_LABEL) {
        logger.info("Diagnostics Data Channel opened", dataChannel);
      } else {
        logger.info("Custom Data Channel opened", dataChannel);
        // TODO: custom data channel
      }
    };

    peerConnection.oniceconnectionstatechange = (event) => {
      try {
        const pc = event.target as RTCPeerConnection;
        logger.debug("oniceconnectionstatechange", pc.iceConnectionState, pc);
      } catch (err) {
        logger.warn("oniceconnectionstatechange error", err);
      }
    };

    peerConnection.onicegatheringstatechange = (event) => {
      try {
        const pc = event.target as RTCPeerConnection;
        logger.debug("onicegatheringstatechange", pc.iceGatheringState, pc);
      } catch (err) {
        logger.warn("onicegatheringstatechange error", err);
      }
    };

    peerConnection.onnegotiationneeded = (event) => {
      try {
        logger.debug("onnegotiationneeded", event.target);
      } catch (err) {
        logger.warn("onnegotiationneeded error", err);
      }
    };

    peerConnection.onsignalingstatechange = (event) => {
      try {
        const pc = event.target as RTCPeerConnection;
        logger.debug("onsignalingstatechange", pc.signalingState, pc);
      } catch (err) {
        logger.warn("onsignalingstatechange error", err);
      }
    };

    peerConnection.ontrack = onTrack;
  }

  /**
   * Missed gateway heartbeats mean the connection is lost even when the websocket still looks
   * open. Armed by the first PING, so a peer whose gateway never pings is never reported.
   */
  private resetHeartbeatWatchdog(peerConnection: RTCPeerConnection, dataChannel: RTCDataChannel) {
    clearTimeout(this.heartbeatWatchdogs.get(dataChannel));
    const timeoutMs = this.options?.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.heartbeatWatchdogs.set(
      dataChannel,
      setTimeout(() => {
        this.heartbeatWatchdogs.delete(dataChannel);
        if (peerConnection === this.publishingPeerConnection || peerConnection === this.subscribingPeerConnection) {
          this.signaling.reportConnectionLost(`no gateway heartbeat for ${timeoutMs}ms`);
        }
      }, timeoutMs),
    );
  }

  // Returns the transceivers it added
  private addStreamToPublishingPeerConnection(mediaStream: MediaStream, codecPreferences?: CodecPreferences): RTCRtpTransceiver[] {
    const added: RTCRtpTransceiver[] = [];
    mediaStream.getTracks().forEach((track) => {
      logger.debug("Adding track to publishing peer connection", track.kind, track.id, mediaStream.id);
      const transceiver = this.publishingPeerConnection!.addTransceiver(track, {
        direction: "sendonly",
        streams: [mediaStream],
      });
      added.push(transceiver);

      // Inject DTMF into one audio track in the stream via the browser's native
      // RTCDTMFSender. rtpSender.dtmf can be null when the browser doesn't
      // support DTMF for this track, so guard before storing.
      const dtmfSender = transceiver.sender.dtmf;
      if (track.kind === TRACK_KIND_AUDIO && dtmfSender && !this.localDtmfSenders.has(mediaStream.id)) {
        this.localDtmfSenders.set(mediaStream.id, dtmfSender);
        // "tonechange" fires once per tone as it's actually played, and once more with
        // an empty tone when the queue drains; only the former is a tone being "sent".
        dtmfSender.addEventListener?.("tonechange", (event: RTCDTMFToneChangeEvent) => {
          if (event.tone) {
            callApp("onDtmfSent", this.dtmfSentHandler, { tone: event.tone, streamId: mediaStream.id });
          }
        });
      }

      if (track.kind === TRACK_KIND_AUDIO) {
        // setCodecPreferences is a strict allowlist: any codec omitted from the list is
        // dropped from the SDP offer. Apply it unconditionally (not just when the caller
        // passes codecPreferences) so telephone-event is always present and RTCDTMFSender
        // can send RFC 4733 DTMF packets, regardless of the browser's default codec offer.
        //
        // RFC 4733: telephone-event shares the primary audio codec's RTP clock, so it MUST
        // be offered at that codec's clock rate (e.g. 48000 alongside Opus). A mismatched
        // telephone-event (e.g. 8000 next to Opus/48000) is silently dropped by the peer and
        // DTMF never reaches the far end — so drop every telephone-event and re-add only the
        // one whose clock rate matches, sourced from prefs or full capabilities.
        const audioCapabilities = typeof RTCRtpSender !== "undefined" ? RTCRtpSender.getCapabilities(TRACK_KIND_AUDIO) : undefined;
        const audioCodecs = codecPreferences?.audio ?? audioCapabilities?.codecs;
        if (audioCodecs) {
          // Strip every telephone-event, then re-add only the one whose clock rate matches the
          // primary (first) media codec, preferring one already in the caller's list and falling
          // back to full capabilities. If none matches, leave the codecs untouched rather than
          // offer a telephone-event the peer will drop.
          const isTelephoneEvent = (c: RTCRtpCodec) => c.mimeType.toLowerCase() === TELEPHONE_EVENT_MIME_TYPE;
          const mediaCodecs = audioCodecs.filter((c) => !isTelephoneEvent(c));
          const primaryClockRate = mediaCodecs[0]?.clockRate;
          const matchesPrimary = (c: RTCRtpCodec) => isTelephoneEvent(c) && c.clockRate === primaryClockRate;
          const telephoneEventCodec = audioCodecs.find(matchesPrimary) ?? audioCapabilities?.codecs.find(matchesPrimary);
          transceiver.setCodecPreferences(telephoneEventCodec ? [...mediaCodecs, telephoneEventCodec] : audioCodecs);
        }
      } else if (track.kind === TRACK_KIND_VIDEO && codecPreferences?.video) {
        transceiver.setCodecPreferences(codecPreferences.video);
      }
    });
    return added;
  }

  private cleanupPublishedStreams(...streams: PublishedStream[]) {
    logger.debug(`cleanupPublishedStreams: ${streams}`);
    if (streams.length === 0) {
      streams = Array.from(this.publishedStreams.values());
    }
    // A publish() waiting for the recovery to re-publish one of these streams will not see it done
    this.settlePublishesAwaitingRecovery(
      new BandwidthRtcError(`Cannot call "offerSdp": not connected`),
      new Set(streams.map((stream) => stream.mediaStream.id)),
    );

    for (const stream of streams) {
      stream.mediaStream.getTracks().forEach((track) => {
        // No publishing peer connection (e.g. after disconnect()) means nothing to remove
        // a transceiver from, but the track still needs to be stopped below.
        (this.publishingPeerConnection?.getTransceivers() ?? [])
          .filter((transceiver) => transceiver.sender.track === track)
          .forEach((transceiver) => {
            this.publishingPeerConnection!.removeTrack(transceiver.sender);
            transceiver.stop();
          });
        track.stop();
      });

      stream.audioLevelDetector?.stop();
      this.localDtmfSenders.delete(stream.mediaStream.id);
      this.publishedStreams.delete(stream.mediaStream.id);
    }
  }

  /**
   * Can be overridden in environments where RTCPeerConnection is not natively present
   * @returns new RTCPeerConnection
   */
  private createPeerConnection() {
    const rtcConfiguration = {
      ...RTC_CONFIGURATION,
      iceServers: [...(this.options?.iceServers || [])],
      iceTransportPolicy: this.options?.iceTransportPolicy || "all",
    };
    logger.info(rtcConfiguration);
    return new RTCPeerConnection(rtcConfiguration);
  }

  /**
   * Can be overridden in environments where MediaStream is not natively present
   * @returns true if input is a MediaStream, false otherwise
   */
  private isMediaStream(input: MediaStreamConstraints | MediaStream) {
    return input instanceof MediaStream;
  }
}
