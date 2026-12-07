if (globalThis.window) {
  require("webrtc-adapter");
}
import { jwtDecode } from "jwt-decode";

import {
  AudioLevelChangeHandler,
  BandwidthRtcError,
  DtmfSentHandler,
  EndpointType,
  HangupResult,
  OutboundConnectionResult,
  RtcAuthParams,
  RtcOptions,
  RtcStream,
} from "./types";
import logger, { LogLevel } from "./logging";

import { BandwidthRtc as BandwidthRtcV1 } from "./v1/bandwidthRtc";
import { CallStatsSnapshot, CodecPreferences, ReadyMetadata, StreamRecoveredEvent } from "./v1/types";

class BandwidthRtc {
  // Event handlers
  private streamAvailableHandler?: { (event: RtcStream): void };
  private streamUnavailableHandler?: { (event: RtcStream): void };
  private readyHandler?: { (readyMetadata: ReadyMetadata): void };
  private dtmfSentHandler?: DtmfSentHandler;
  private errorHandler?: { (error: Error): void };
  private streamRecoveredHandler?: { (event: StreamRecoveredEvent): void };
  private reconnectingHandler?: { (): void };
  private reconnectedHandler?: { (): void };

  private logLevel?: LogLevel;
  private delegate?: BandwidthRtcV1;

  constructor(logLevel?: LogLevel) {
    if (logLevel) {
      this.setLogLevel(logLevel);
    }
    this.setMicEnabled = this.setMicEnabled.bind(this);
    this.setCameraEnabled = this.setCameraEnabled.bind(this);
    this.delegate = this.createDelegateObject();
  }

  /**
   * Creates the delegate object using the specific version
   * @param authParams connection credentials with version
   * @returns
   */
  private createDelegateObject(): BandwidthRtcV1 {
    // TODO: clean
    // const rtcVersion = jwtPayload.v?.toLowerCase();

    let delegate: BandwidthRtcV1 | undefined;

    // logger.info(`Using device API version ${rtcVersion}`);
    // switch (rtcVersion) {
    //   case "v3": {
    delegate = new BandwidthRtcV1(this.logLevel);
    //     break;
    //   }
    //   default: {
    //     throw new BandwidthRtcError(`${rtcVersion} is not supported by the Bandwidth WebRTC SDK.`);
    //   }
    // }

    return delegate;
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
    // this.delegate = this.createDelegateObject(authParams);

    if (this.streamAvailableHandler) {
      this.delegate!.onStreamAvailable(this.streamAvailableHandler);
    }

    if (this.streamUnavailableHandler) {
      this.delegate!.onStreamUnavailable(this.streamUnavailableHandler);
    }

    if (this.readyHandler) {
      this.delegate!.onReady(this.readyHandler);
    }

    if (this.dtmfSentHandler) {
      this.delegate!.onDtmfSent(this.dtmfSentHandler);
    }

    if (this.errorHandler) {
      this.delegate!.onError(this.errorHandler);
    }

    if (this.streamRecoveredHandler) {
      this.delegate!.onStreamRecovered(this.streamRecoveredHandler);
    }

    if (this.reconnectingHandler) {
      this.delegate!.onReconnecting(this.reconnectingHandler);
    }

    if (this.reconnectedHandler) {
      this.delegate!.onReconnected(this.reconnectedHandler);
    }

    return this.delegate!.connect(authParams, options);
  }

  /**
   * Set the log level for logs that will appear in the browser's console
   * Defaults to "warn"
   * @param logLevel log level
   */
  setLogLevel(logLevel: LogLevel) {
    this.logLevel = logLevel;
    logger.level = logLevel;
  }

  /**
   * Set the function that will be called when a subscribed stream becomes available. A call first
   * offered while the session reconnects is announced once it has reconnected, after onReconnected.
   * @param callback callback function
   */
  onStreamAvailable(callback: { (event: RtcStream): void }): void {
    this.streamAvailableHandler = callback;
    if (this.delegate) {
      this.delegate.onStreamAvailable(callback);
    }
  }

  /**
   * Set the function that will be called when a subscribed stream becomes unavailable
   * @param callback callback function
   */
  onStreamUnavailable(callback: { (event: RtcStream): void }): void {
    this.streamUnavailableHandler = callback;
    if (this.delegate) {
      this.delegate.onStreamUnavailable(callback);
    }
  }

  /**
   * Set the function that will be called when a subscribed stream becomes unavailable
   * @param callback callback function
   */
  onReady(callback: { (readyMetadata: ReadyMetadata): void }): void {
    this.readyHandler = callback;
    if (this.delegate) {
      this.delegate.onReady(callback);
    }
  }

  /**
   * Set the function that will be called each time a DTMF tone is actually played
   * on a published stream.
   * @param callback callback function
   */
  onDtmfSent(callback: DtmfSentHandler): void {
    this.dtmfSentHandler = callback;
    if (this.delegate) {
      this.delegate.onDtmfSent(callback);
    }
  }

  /**
   * Set the function that will be called when the session ends without the application asking:
   * the connection was lost and could not be re-established. Call streams have already been
   * reported on onStreamUnavailable. Also called for errors that leave the session unusable,
   * such as a failure to republish media after a reconnect.
   * @param callback callback function
   */
  onError(callback: { (error: Error): void }): void {
    this.errorHandler = callback;
    if (this.delegate) {
      this.delegate.onError(callback);
    }
  }

  /**
   * Set the function that will be called when a call stream survived a lost connection. The
   * MediaStream the application received on onStreamAvailable stays valid: the SDK swaps the
   * new remote tracks into it. Remote track ids change; the event maps old ids to new ones.
   * @param callback callback function
   */
  onStreamRecovered(callback: { (event: StreamRecoveredEvent): void }): void {
    this.streamRecoveredHandler = callback;
    if (this.delegate) {
      this.delegate.onStreamRecovered(callback);
    }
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
    if (this.delegate) {
      this.delegate.onReconnecting(callback);
    }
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
    if (this.delegate) {
      this.delegate.onReconnected(callback);
    }
  }

  /**
   * Returns an array of available video input devices
   */
  getVideoInputs(): Promise<MediaDeviceInfo[]> {
    return this.getMediaDevices("videoinput");
  }

  /**
   * Enable/disable the camera (video tracks)
   * @param enabled whether video streams should be enabled
   * @param stream specific stream to operate on; optional, defaults to all streams
   */
  setCameraEnabled(enabled: boolean, stream?: RtcStream | string) {
    if (!this.delegate) {
      throw new BandwidthRtcError("You must call 'connect' before 'setCameraEnabled'");
    }

    // @ts-ignore
    return this.delegate.setCameraEnabled(enabled, stream);
  }

  /**
   * Publish media to the Bandwidth WebRTC platform
   *
   * This function can publish an existing MediaStream, or it can create and publish a new media stream from MediaStreamConstraints
   * @param input existing media or specific constraints to publish (optional, defaults to basic audio/video constraints)
   * @param audioLevelChangeHandler handler that can be called when the audio level of the published stream changes (optional)
   * @param alias stream alias/tag that will be included in subscription events and billing records, should not be PII (optional)
   * @param codecPreferences preferred audio and video codecs (optional, should almost never be needed)
   */
  async publish(
    input?: MediaStreamConstraints | MediaStream,
    audioLevelChangeHandler?: AudioLevelChangeHandler,
    alias?: string,
    codecPreferences?: CodecPreferences,
  ): Promise<RtcStream> {
    if (!this.delegate) {
      throw new BandwidthRtcError("You must call 'connect' before 'publish'");
    }

    return this.delegate.publish(input, audioLevelChangeHandler, alias, codecPreferences);
  }

  /**
   * Unpublish one or more streams.
   * @param streams streams to unpublish; leave empty to unpublish all streams
   */
  async unpublish(...streams: RtcStream[] | string[]) {
    if (!this.delegate) {
      throw new BandwidthRtcError("You must call 'connect' before 'unpublish'");
    }

    // @ts-ignore
    return this.delegate.unpublish(...streams);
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

  sendDtmf(tone: string, streamId?: string, duration: number = 100, interToneGap: number = 70) {
    if (!this.delegate) {
      throw new BandwidthRtcError("You must call 'connect' before 'sendDtmf'");
    }

    return this.delegate.sendDtmf(tone, streamId, duration, interToneGap);
  }

  /**
   * Enable/disable the mic (audio tracks)
   * @param enabled whether audio streams should be enabled
   * @param stream specific stream to operate on; optional, defaults to all streams
   */
  setMicEnabled(enabled: boolean, stream?: RtcStream | string) {
    if (!this.delegate) {
      throw new BandwidthRtcError("You must call 'connect' before 'setMicEnabled'");
    }

    // @ts-ignore
    return this.delegate.setMicEnabled(enabled, stream);
  }

  /**
   * Get a call quality snapshot from the native WebRTC stats, including RTCP data from the remote receiver
   * @param previousSnapshot optional earlier snapshot, used to compute inbound/outbound bitrate
   */
  getCallStats(previousSnapshot?: CallStatsSnapshot): Promise<CallStatsSnapshot> {
    if (!this.delegate) {
      throw new BandwidthRtcError("You must call 'connect' before 'getCallStats'");
    }
    return this.delegate.getCallStats(previousSnapshot);
  }

  /**
   * Disconnect from the Bandwidth WebRTC platform, and tear down all published streams
   */
  disconnect() {
    if (!this.delegate) {
      throw new BandwidthRtcError("You must call 'connect' before 'disconnect'");
    }

    return this.delegate.disconnect();
  }

  requestOutboundConnection(id: string, type: EndpointType): Promise<OutboundConnectionResult> {
    if (!this.delegate) {
      throw new BandwidthRtcError("You must call 'connect' before 'requestOutboundConnection'");
    }
    return this.delegate.requestOutboundConnection(id, type);
  }

  hangupConnection(endpoint: string, type: EndpointType): Promise<HangupResult> {
    if (!this.delegate) {
      throw new BandwidthRtcError("You must call 'connect' before 'hangupConnection'");
    }
    return this.delegate.hangupConnection(endpoint, type);
  }

  /**
   * Accept an incoming stream surfaced by onStreamAvailable with autoAccepted=false.
   * The gateway opens its egress gate so call audio flows in both directions. No-op
   * when autoAccept was left on (the gateway already opened the gate).
   */
  acceptStream(): Promise<void> {
    if (!this.delegate) {
      throw new BandwidthRtcError("You must call 'connect' before 'acceptStream'");
    }
    return this.delegate.acceptStream();
  }

  /**
   * Decline an incoming stream surfaced by onStreamAvailable with autoAccepted=false.
   * The gateway keeps its egress gate closed and cancels the call, ending the
   * remote leg; onStreamUnavailable follows.
   */
  declineStream(): Promise<void> {
    if (!this.delegate) {
      throw new BandwidthRtcError("You must call 'connect' before 'declineStream'");
    }
    return this.delegate.declineStream();
  }
}

interface JwtPayload {
  a?: string;
  p?: string;
  v?: string;
  exp?: string;
  tid?: string;
  iss?: string;
}

export default BandwidthRtc;
