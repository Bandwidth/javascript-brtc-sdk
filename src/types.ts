export enum AudioLevel {
  SILENT = "silent",
  LOW = "low",
  HIGH = "high",
}

export enum MediaAggregationType {
  NONE = "NONE",
  COMPOSITE = "COMPOSITE",
}

export enum MediaType {
  AUDIO = "AUDIO",
  VIDEO = "VIDEO",
  APPLICATION = "APPLICATION",
}

export enum EndpointType {
  ENDPOINT = "ENDPOINT",
  CALL_ID = "CALL_ID",
  PHONE_NUMBER = "PHONE_NUMBER",
}

export type AudioLevelChangeHandler = { (audioLevel: AudioLevel): void };

export interface DtmfSentEvent {
  /** The DTMF tone that was just played, e.g. "1" or "#" */
  tone: string;
  /** Id of the published MediaStream the tone was sent on */
  streamId: string;
}

export type DtmfSentHandler = { (event: DtmfSentEvent): void };

/**
 * @property {string} endpointToken - The endpoint token is a "string" in the JWT format.
 * To be possible the token utilization, parse the token using "jwt_decode" function, the expected result should be a {@link JwtPayload} object.
 */
export interface RtcAuthParams {
  endpointToken: string;
}

export interface RtcOptions {
  websocketUrl?: string;
  iceServers?: RTCIceServer[];
  iceTransportPolicy?: RTCIceTransportPolicy;
  /**
   * When true (default), the gateway opens its egress gate as soon as the call
   * bridges, so audio flows immediately and onStreamAvailable reports
   * autoAccepted=true. Set to false to park the call (ringing, no audio) and
   * prompt the user: call acceptStream to open the gate or declineStream to end
   * the call. Passed to the gateway via setMediaPreferences.
   */
  autoAccept?: boolean;
  /**
   * When the connection is lost without the application asking (the websocket closes or
   * dies, gateway heartbeats stop arriving, a peer connection fails), the SDK reconnects to
   * the same session, always as the same device, so the call survives with a short gap in media.
   * This is how long after the loss a new attempt may still start, in milliseconds. After it, the
   * SDK reports the call streams ended and the session lost (onError, terminal). Default 60000.
   */
  recoveryWindowMs?: number;
  /** Pause between a failed recovery attempt and the next one starting, in milliseconds. Default 1000. */
  recoveryAttemptIntervalMs?: number;
  /**
   * The gateway sends a heartbeat on each peer connection every 3 seconds. If none arrives on
   * a peer for this long, in milliseconds, the connection counts as lost. Default 10000.
   */
  heartbeatTimeoutMs?: number;
}

export interface RtcStream {
  mediaTypes: MediaType[];
  mediaStream: MediaStream;
  /** Identity of the caller, from the gateway's subscribe offer track metadata. */
  from?: string;
  /** Kind of the caller identity (e.g. "call", "endpoint"). */
  fromType?: string;
  /**
   * True when the gateway auto-accepted the stream (audio already flowing). When
   * false, the call is parked/ringing: prompt the user and call acceptStream or
   * declineStream. False when the gateway did not say.
   */
  autoAccepted?: boolean;
  /** Free-form tags forwarded by the gateway, if any. */
  tags?: string;
}

/**
 * What went wrong, on an error passed to onError. The values are the same in every Bandwidth RTC SDK.
 */
export enum BandwidthRtcErrorCode {
  /** Terminal. The connection was lost and could not be recovered: the gateway refused, or no attempt succeeded within the recovery window. */
  CONNECTION_LOST = "CONNECTION_LOST",
  /** Terminal. The gateway closed the connection with a code that ends the session (4401 or 4409). */
  CONNECTION_CLOSED = "CONNECTION_CLOSED",
  /** Terminal. connect() could not set the session up: the gateway refused it, or media setup failed. */
  CONNECT_FAILED = "CONNECT_FAILED",
  /** Not terminal. Re-publishing local media after a reconnect failed; the session is up but does not send that media. */
  REPUBLISH_FAILED = "REPUBLISH_FAILED",
}

export class BandwidthRtcError extends Error {
  /** Set on every error passed to onError; see BandwidthRtcErrorCode. */
  code?: BandwidthRtcErrorCode;
  /**
   * Set on every error passed to onError. true: the session has ended and the SDK will not
   * reconnect; call connect() to start again. false: the session is still up.
   */
  terminal?: boolean;

  constructor(message?: string, details?: { code: BandwidthRtcErrorCode; terminal: boolean }) {
    super(message);
    if (details) {
      this.code = details.code;
      this.terminal = details.terminal;
    }
  }
}

export interface ReadyMetadata {
  endpointId: string;
  deviceId: string;
  territory: string; // TODO enum
  region: string; // TODO enum
}

export interface OutboundConnectionResult {
  accepted: boolean;
}

export interface HangupResult {
  result: string;
}
