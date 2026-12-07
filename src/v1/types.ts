import { MediaType } from "../types";
import type AudioLevelDetector from "../audioLevelDetector";

export interface SetMediaPreferencesWebRtcResponse {
  endpointId: string;
  deviceId: string;
  publishSdpOffer: SdpOffer;
  /** May carry the details of calls it offers, as an sdpOffer notification does */
  subscribeSdpOffer: SdpOffer & CallDetailsByOffer;
}
/** The stream ids a recoverSession request carries, so the gateway can rebuild the peers. */
export interface RecoverSessionParams {
  /** msid of each local stream being published */
  publishStreamIds: string[];
  /** Each call stream being received, with the mid of its m-section on the subscribing peer */
  subscribeStreams: { streamId: string; mid: string }[];
}

/** Result of recoverSession: the setMediaPreferences shape, plus whether the session was recovered. */
export interface RecoverSessionResult extends SetMediaPreferencesWebRtcResponse {
  recovered: boolean;
  /** "cannotRecover" when recovered is false */
  reason?: string;
}

/** Fired after a call stream survived a recovery: new remote tracks were swapped into the stream object the application holds. */
export interface StreamRecoveredEvent {
  /** The gateway's id for the stream; the same as mediaStream.id, and unchanged by a recovery */
  streamId: string;
  /** The same MediaStream object the application received on onStreamAvailable */
  mediaStream: MediaStream;
  /** Old remote track id to the new one that replaced it; remote track ids are not preserved by a recovery */
  trackIds: { [oldTrackId: string]: string };
}

export interface SdpOffer {
  peerType: string;
  sdpOffer: string;
}

export interface SdpAnswer {
  peerType: string;
  sdpAnswer: string;
}

/**
 * The caller details a subscribe offer carries for the calls it offers: under the id of the track the
 * gateway offers, and, from gateways that send it, under the stream id. A subscribe offer carries
 * them wherever it comes: an sdpOffer notification, or a setMediaPreferences or recoverSession answer.
 */
export interface CallDetailsByOffer {
  /**
   * Per-track stream metadata keyed by track id, sent alongside the offer that
   * adds a call's subscribe track. The SDK derives stream-available from the
   * offer gaining an active audio m-section (ontrack) rather than from a
   * separate RPC; this map lets it enrich that event with caller identity.
   * Present only on the offer that adds a call's track; omitted otherwise.
   */
  trackMetadata?: {
    [trackId: string]: TrackMetadata;
  };
  /** The same details keyed by stream id. Read first: the stream id names the call alone. */
  streamMetadata?: {
    [streamId: string]: TrackMetadata;
  };
}

export interface SubscribeSdpOffer extends CallDetailsByOffer {
  sdpOffer: string;
  sdpRevision: number;
  /** "publish" routes to the publishing connection; absent means subscribe, for older gateways. */
  peerType?: string;
}

/**
 * Caller identity for a single subscribe track, carried on the gateway's
 * subscribe sdpOffer. Intentionally omits the internal BRTC call id, which the
 * browser has no use for.
 */
export interface TrackMetadata {
  from?: string;
  fromType?: string;
  autoAccepted?: boolean;
  tags?: string;
}

export interface PublishSdpAnswer {
  sdpAnswer: string;
  endpointId: string;
}

export interface StreamMetadata {
  media: string;
  mediaTypes: MediaType[];
  alias?: string;
  endpointId?: string;
}

export interface StreamPublishMetadata {
  alias?: string;
}

export interface DataChannelPublishMetadata {
  label: string;
  streamId: number;
}

export interface PublishedStream {
  mediaStream: MediaStream;
  metadata?: StreamPublishMetadata;
  /**
   * Codec preferences the stream was originally published with. Retained so a
   * republish after a reconnect negotiates the same codecs as the first publish.
   */
  codecPreferences?: CodecPreferences;
  /**
   * Constraints the stream was acquired with, when the SDK acquired it. Retained
   * so tracks that ended while the websocket was down can be re-acquired from the
   * same devices. Undefined when the application supplied its own MediaStream.
   */
  constraints?: MediaStreamConstraints;
  /** The audio level detector attached to this stream, if any, so it can be stopped on unpublish. */
  audioLevelDetector?: AudioLevelDetector;
}

export interface PublishMetadata {
  mediaStreams: {
    [streamId: string]: StreamPublishMetadata;
  };
  dataChannels: {
    [dataChannelLabel: string]: DataChannelPublishMetadata;
  };
}

export interface CodecPreferences {
  audio?: RTCRtpCodec[];
  video?: RTCRtpCodec[];
}

export interface ReadyMetadata {
  endpointId: string;
  deviceId: string;
  territory: string; // TODO enum
  region: string; // TODO enum
}

/** Audio RTP counters of one peer connection, summed over its audio streams */
export interface PeerCallStats {
  packetsSent: number;
  bytesSent: number;
  packetsReceived: number;
  bytesReceived: number;
}

/**
 * Call quality snapshot parsed from native WebRTC stats. Times are in seconds, bitrates in bits/s.
 * A field the browser has not reported yet is 0, so 0 does not always mean a perfect value.
 */
export interface CallStatsSnapshot {
  packetsReceived: number;
  packetsLost: number;
  bytesReceived: number;
  jitter: number;
  audioLevel: number;
  packetsSent: number;
  bytesSent: number;
  roundTripTime: number;
  codec: string;
  inboundBitrate: number;
  outboundBitrate: number;
  /** Unix time in seconds */
  timestamp: number;
  /** RTCP remote-inbound-rtp fractionLost; 0 until the first receiver report arrives */
  remoteFractionLost: number;
  /** RTCP remote-inbound-rtp jitter */
  remoteJitter: number;
  /** RTCP remote-inbound-rtp roundTripTime */
  rtcpRoundTripTime: number;
  /** Counters of the peer connection that sends local media. Normally only the sent fields are non-zero. */
  publishPeer: PeerCallStats;
  /** Counters of the peer connection that receives remote media. Normally only the received fields are non-zero. */
  subscribePeer: PeerCallStats;
}
