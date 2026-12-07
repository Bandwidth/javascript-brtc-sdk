const sdkVersion = require("../../package.json").version;
import { v4 as uuid } from "uuid";
import { EventEmitter } from "events";
import { RpcClient as JsonRpcClient, RpcTimeoutError } from "./rpcClient";
import logger from "../logging";
import { BandwidthRtcError, BandwidthRtcErrorCode, EndpointType, HangupResult, OutboundConnectionResult, RtcAuthParams, RtcOptions } from "../types";
import {
  PublishSdpAnswer,
  PublishMetadata,
  ReadyMetadata,
  RecoverSessionParams,
  RecoverSessionResult,
  SetMediaPreferencesWebRtcResponse,
  SdpAnswer,
} from "./types";
import { Diagnostics, DiagnosticsBatcher } from "./diagnostics";

/**
 * How long after a loss is noticed a new recovery attempt may still start. With the default pause
 * that is about 60 attempts, every one with the same device id and a rising recover=N.
 */
export const DEFAULT_RECOVERY_WINDOW_MS = 60_000;
/** Pause between a failed recovery attempt and the next one starting. */
export const DEFAULT_RECOVERY_ATTEMPT_INTERVAL_MS = 1_000;

/**
 * Close codes that end the session for good, with no recovery. Both are reserved by the
 * gateway (4401 auth failure, 4409 displaced by another device) and nothing sends them:
 * the gateway refuses those cases with an HTTP status before the upgrade instead.
 */
const TERMINAL_CLOSE_CODES = new Set([4401, 4409]);

/**
 * Where the connection is in its life.
 * - idle: no session; before connect(), or after it ended.
 * - connecting: the application's connect() is opening the first socket.
 * - connected: the gateway accepted the session (setMediaPreferences or recoverSession answered).
 * - recovering: the session was lost; reconnecting with recover=N to the same session, as the same
 *   device. There is no other way back: the SDK never connects as a new device on its own.
 * - rebuilding: the gateway answered recoverSession; the peer connections are being rebuilt. The
 *   recovery is complete only once both are connected, so a loss here is a failed attempt of the
 *   same recovery.
 * - ending: the session has ended for good and the owner is being told. Nothing reconnects it, and a
 *   connect() made from that notification starts a new session.
 */
type ConnectionState = "idle" | "connecting" | "connected" | "recovering" | "rebuilding" | "ending";

// JSON-RPC 2.0's "method not found". A gateway from before session recovery answers recoverSession
// with it.
const METHOD_NOT_FOUND = -32601;
const isMethodNotFound = (err: any): boolean => Boolean(err) && !(err instanceof Error) && err.code === METHOD_NOT_FOUND;

// Log lines also go to the gateway in the diagnostics batch, so the endpoint token must never appear in them
const redactToken = (url: string): string => url.replace(/endpointToken=[^&]*/, "endpointToken=<redacted>");

/**
 * Handshake failures that will keep recurring for as long as the underlying
 * condition holds, keyed by the `ws` error message for a non-101 response.
 *
 * The client is built with unlimited auto-reconnect, so without this the SDK
 * retries these forever — several times a second against a gateway that is
 * telling it, correctly, that the connection cannot be established. Reconnect
 * is disabled and the error surfaced instead, leaving retry policy to the app.
 *
 * Note this only works under Node: browsers do not expose the HTTP status of a
 * failed websocket upgrade to the error handler.
 */
const FATAL_HANDSHAKE_ERRORS: Record<string, { status: number; logMessage: string; error: string }> = {
  "Unexpected server response: 403": {
    status: 403,
    logMessage: "Authentication error: Invalid token",
    error: "Invalid token",
  },
  "Unexpected server response: 409": {
    status: 409,
    logMessage: "Endpoint already has an active connection from a different device",
    error: "Endpoint already has an active connection",
  },
};

/**
 * Close codes that let rpc-websockets reconnect the first socket while connect() is
 * still setting the session up. Every other code, including ones this SDK doesn't
 * recognize, tears the connection down instead of retrying it. Once the session is
 * established, a close goes to connectionLost() instead.
 */
const RETRY_CLOSE_CODES = new Set([1001]);

/**
 * One connect() call's first socket while the session is set up on it. Kept per call, not in fields,
 * so a late event from an earlier call's socket can never read a later call's state.
 */
type FirstSocketSetup = {
  ws: JsonRpcClient;
  // Settles that connect() call
  waiter: { resolve: () => void; reject: (error: Error) => void };
  // Until the session is established, rpc-websockets auto-reconnects with a brand new underlying
  // WebSocket (same JsonRpcClient instance), so "open" fires again on every reconnect
  hasConnectedOnce: boolean;
  // How long connect()'s own retries may go on, from the first that failed (recoveryWindowMs)
  windowMs: number;
  // When that window ends; set by the first failed retry
  retryDeadline?: number;
  // Why the latest retry failed, for the error connect() fails with
  lastFailure: string;
};

class Signaling extends EventEmitter {
  private defaultWebsocketUrl: string = "wss://gateway.pv.prod.global.aws.bandwidth.com/prod/gateway-service/api/v1/endpoints";
  private ws: JsonRpcClient | null = null;
  private pingInterval?: NodeJS.Timeout;
  // This instance's device id, sent on every connect: the first, every recovery attempt and every
  // later connect(). It is never replaced.
  private readonly uniqueDeviceId: string = uuid();
  // The application has been told this session is ready. It is told once per session: a gateway
  // that sends ready again (a repeat, or a replay after a recovery) changes nothing.
  private readyReported: boolean = false;
  private diagnosticsBatcher?: DiagnosticsBatcher;
  private rtcOptions?: RtcOptions;
  private authParams?: RtcAuthParams;

  private state: ConnectionState = "idle";
  // Changes every time the current socket is replaced or dropped, so work started for one socket
  // can tell it no longer belongs to the session
  private socketGeneration = 0;
  // Recovery connects made in this session, across every loss; sent as recover=N and in
  // recoverSession. Only a connect() by the application starts the count again.
  private recoveryAttempt = 0;
  // Date.now() after which no new recovery attempt starts
  private recoveryDeadline = 0;
  // The pause after a failed recovery attempt, before the next one starts
  private attemptPauseTimer?: ReturnType<typeof setTimeout>;
  // The end of the recovery window while an attempt's socket is opening: a socket still not open
  // then is abandoned
  private recoveryWindowTimer?: ReturnType<typeof setTimeout>;
  // disconnect() was called while reconnecting: send a leave once the session is back
  private leaveRequested = false;
  // Counts disconnect() calls; a later connect() does not undo one, unlike the state
  private disconnectRequests = 0;
  // connect() calls made while reconnecting: settled with the outcome of that reconnect
  private sessionWaiters: { resolve: () => void; reject: (error: Error) => void }[] = [];
  // The connect() call still waiting for the gateway's first ready on its socket. A loss after the
  // setup is answered and before that ready is a recovery, and this call then settles with it.
  private connectWaiter?: { resolve: () => void; reject: (error: Error) => void };
  // Ends connect()'s own retries before the setup is answered once recoveryWindowMs has passed
  // since the first of them failed
  private setupRetryTimer?: ReturnType<typeof setTimeout>;
  // A recovery attempt's socket until the gateway's answer to its recoverSession is taken (rebuildOn):
  // nothing but that attempt's own requests is written there before then
  private socketAwaitingRecovery: JsonRpcClient | null = null;
  // Supplies the stream ids recoverSession carries; set by the owner of the peer connections
  private recoverSessionParams: () => RecoverSessionParams = () => ({ publishStreamIds: [], subscribeStreams: [] });

  constructor(diagnosticsBatcher?: DiagnosticsBatcher) {
    super();
    if (diagnosticsBatcher) {
      this.diagnosticsBatcher = diagnosticsBatcher;
      this.diagnosticsBatcher.on("diagnostics", this.sendDiagnostics.bind(this));
    }
  }

  connect(authParams: RtcAuthParams, options?: RtcOptions) {
    if (this.isRecovering) {
      // The session is being reconnected already: start nothing new, and settle with the outcome.
      // After a disconnect() it is not (isRecovering is false): the attempts that only deliver the
      // leave are stopped below, with no leave, and a new session starts.
      logger.info("connect() while reconnecting; waiting for the reconnect in progress");
      return new Promise<void>((resolve, reject) => this.sessionWaiters.push({ resolve, reject }));
    }

    return new Promise<void>((resolve, reject) => {
      if (this.ws || this.state !== "idle") {
        // A prior connect() left a client behind. Tear it down before replacing
        // this.ws — otherwise the old client's unlimited auto-reconnect keeps
        // running in the background forever. Its "open" handler calls
        // setMediaPreferences() via this.ws, which by then points at the new
        // client, so the orphaned socket never sends anything on its own
        // connection and just sits idle until the gateway reaps it. A recovery
        // still in progress is cancelled the same way.
        this._disconnect(false);
      }

      const ws = this.openFirstSocket(authParams, options);
      const setup: FirstSocketSetup = {
        ws,
        waiter: { resolve, reject },
        hasConnectedOnce: false,
        windowMs: this.rtcOptions!.recoveryWindowMs ?? DEFAULT_RECOVERY_WINDOW_MS,
        lastFailure: "",
      };

      this.forwardGatewayEvents(ws);
      ws.on("open", () => this.onFirstSocketOpen(setup));
      this.connectWaiter = setup.waiter;
      ws.on("ready", (readyMetadata: ReadyMetadata) => this.onFirstSocketReady(setup, readyMetadata));
      ws.on("error", (error: ErrorEvent) => this.onFirstSocketError(setup, error));
      ws.on("close", (code: number) => this.onFirstSocketClose(setup, code));
    });
  }

  /**
   * Starts a new session for connect(): takes its options and credentials, and opens its first socket.
   * While connect() sets the session up, rpc-websockets retries that socket itself. Once the session
   * is established that is switched off, and a lost connection goes to connectionLost() instead.
   */
  private openFirstSocket(authParams: RtcAuthParams, options?: RtcOptions): JsonRpcClient {
    let rtcOptions: RtcOptions = {
      websocketUrl: this.defaultWebsocketUrl,
    };

    if (options) {
      rtcOptions = { ...rtcOptions, ...options };
    }
    this.rtcOptions = rtcOptions;
    this.authParams = authParams;
    this.state = "connecting";
    this.recoveryAttempt = 0;
    this.readyReported = false;
    const websocketUrl = this.websocketUrl();
    logger.debug(`Connecting to ${redactToken(websocketUrl)}`);
    console.log(`Connecting to ${redactToken(websocketUrl)}`);

    const ws = new JsonRpcClient(websocketUrl, {
      autoconnect: true,
      reconnect: true,
      max_reconnects: 0, // Unlimited
    });

    logger.debug(`Connected to ${redactToken(websocketUrl)}`);
    this.ws = ws;
    this.socketGeneration++;
    return ws;
  }

  /**
   * The session cannot continue on connect()'s socket: tear it down and tell the application. On a
   * reconnect the connect() promise has already settled, so the event is the only thing that reaches it.
   */
  private failSetup(setup: FirstSocketSetup, error: Error) {
    this.endFailedSetup(setup.waiter, error, false);
  }

  /**
   * The one way a setup that failed ends: torn down first (with a leave when the gateway has a session
   * for this device), then connect() rejects and onError gets the same error. In that order, a
   * connect() the application makes from inside onError starts on a clean slate and nothing tears it
   * down afterwards.
   */
  private endFailedSetup(waiter: { reject: (error: Error) => void } | undefined, error: Error, leave: boolean) {
    logger.error(error.message);
    this.connectWaiter = undefined;
    this._disconnect(leave);
    waiter?.reject(error);
    this.emit("fatalError", error);
  }

  /**
   * Before the setup is answered, the websocket client retries by itself, every second, a socket
   * that never opened or one the gateway closed with 1001, as on main. It may do so for
   * recoveryWindowMs (the same window a recovery uses) from the first failure. A retry whose
   * socket is open when the window ends goes on; otherwise connect() fails once and the retries
   * stop (closing the socket turns them off).
   */
  private setupRetryFailed(setup: FirstSocketSetup, reason: string) {
    setup.lastFailure = reason;
    if (setup.retryDeadline !== undefined && Date.now() >= setup.retryDeadline) {
      this.failSetup(
        setup,
        new BandwidthRtcError(`Could not connect within ${setup.windowMs}ms: ${reason}`, { code: BandwidthRtcErrorCode.CONNECT_FAILED, terminal: true }),
      );
      return;
    }
    if (setup.retryDeadline !== undefined) {
      return;
    }
    setup.retryDeadline = Date.now() + setup.windowMs;
    this.setupRetryTimer = setTimeout(() => {
      this.setupRetryTimer = undefined;
      if (this.ws !== setup.ws || this.state !== "connecting" || this.socketOpen) {
        return;
      }
      this.failSetup(
        setup,
        new BandwidthRtcError(`Could not connect within ${setup.windowMs}ms: ${setup.lastFailure}`, {
          code: BandwidthRtcErrorCode.CONNECT_FAILED,
          terminal: true,
        }),
      );
    }, setup.windowMs);
  }

  /** connect()'s socket opened (again, on a retry before the setup is answered): set the session up on it. */
  private async onFirstSocketOpen(setup: FirstSocketSetup) {
    const { ws } = setup;
    logger.debug("Websocket open");
    const isReconnect = setup.hasConnectedOnce;
    setup.hasConnectedOnce = true;
    if (!isReconnect && globalThis.addEventListener) {
      globalThis.addEventListener("beforeunload", (event) => {
        this.disconnect();
      });
    }
    let preferencesResponse;
    try {
      preferencesResponse = await this.setMediaPreferences();
    } catch (err: any) {
      // A close fails this call too, and the close handler owns what happens next.
      if (this.ws !== ws || !this.socketOpen) {
        return;
      }
      this.failSetup(
        setup,
        new BandwidthRtcError(`setMediaPreferences failed: ${err?.message ?? err}`, { code: BandwidthRtcErrorCode.CONNECT_FAILED, terminal: true }),
      );
      return;
    }
    // logger.debug(`Media preferences set`, preferencesResponse);
    // Disconnected, or replaced by another connect(), while the call was in flight
    if (this.ws !== ws) {
      return;
    }
    this.sessionEstablished(ws);
    // Setup Peers. isReconnect tells the caller whether existing peer connections/media
    // need to be rebuilt and re-published, rather than created for the first time.
    this.emit("init", preferencesResponse, isReconnect);
    logger.debug("Websocket configured");
  }

  /** The gateway's ready on connect()'s socket: connect() resolves. */
  private async onFirstSocketReady(setup: FirstSocketSetup, readyMetadata: ReadyMetadata) {
    if (this.connectWaiter === setup.waiter) {
      this.connectWaiter = undefined;
    }
    this.handleReady(readyMetadata);
    setup.waiter.resolve();
  }

  private onFirstSocketError(setup: FirstSocketSetup, error: ErrorEvent) {
    const { ws } = setup;
    const fatal = FATAL_HANDSHAKE_ERRORS[error.message];
    if (fatal) {
      logger.error(fatal.logMessage);
      ws.close(fatal.status);
      ws.setAutoReconnect(false);
      // One error object for both connect() and onError; no leave, since the session was never set up
      this.failSetup(setup, new BandwidthRtcError(fatal.error, { code: BandwidthRtcErrorCode.CONNECT_FAILED, terminal: true }));
      return;
    }
    // An established session that hits a socket error is lost, whether or not a close follows
    if (this.state === "connected") {
      this.socketLost(ws, `websocket error: ${error?.message}`);
      return;
    }
    // TODO: make this a more informative error message
    logger.error(`Websocket error: ${error.message}`);
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
    }
    // Before the setup is answered: a socket that failed to open, which the client retries
    if (this.state === "connecting") {
      this.setupRetryFailed(setup, `websocket error: ${error?.message}`);
    }
  }

  private onFirstSocketClose(setup: FirstSocketSetup, code: number) {
    const { ws } = setup;
    logger.debug(`Websocket closed: ${code}`);
    if (this.state === "connected") {
      this.socketLost(ws, `websocket closed with code ${code}`, code);
      return;
    }
    // Before the gateway has answered the setup this is a connect failure: connect() fails once,
    // with no recovery and no retry of our own; the application decides. 1001 still lets
    // rpc-websockets retry, as on main, within the window (setupRetryFailed).
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
    }
    if (RETRY_CLOSE_CODES.has(code)) {
      this.setupRetryFailed(setup, `websocket closed with code ${code}`);
    } else {
      // rpc-websockets schedules its own reconnect synchronously, before it
      // fires the "close" event we're handling here, so setAutoReconnect(false)
      // alone is too late — the pending timer has to be cleared directly.
      clearTimeout((ws as any).reconnect_timer_id);
      ws.setAutoReconnect(false);
      // Rejects connect(), or, when the gateway's ready already resolved it, is the one terminal error
      this.failSetup(
        setup,
        new BandwidthRtcError(`Connection closed with code ${code} before the session was set up`, {
          code: BandwidthRtcErrorCode.CONNECT_FAILED,
          terminal: true,
        }),
      );
    }
  }

  // The autoAccept this session asks for: setMediaPreferences sends it, and every recoverSession
  // sends the same value, so the two cannot disagree
  private get autoAccept(): boolean {
    return this.rtcOptions?.autoAccept ?? true;
  }

  private setMediaPreferences(): Promise<{}> {
    const autoAccept = this.autoAccept;
    // supportsRecovery tells the gateway that this SDK reconnects a session whose connection drops,
    // with recoverSession. A gateway that does not know the param ignores it.
    logger.debug(`Calling "setMediaPreferences"`, { protocol: "WEBRTC", autoAccept, supportsRecovery: true });
    return this.ws?.call("setMediaPreferences", {
      protocol: "WEBRTC",
      autoAccept,
      supportsRecovery: true,
    }) as Promise<SetMediaPreferencesWebRtcResponse>;
  }

  /**
   * Set the function that supplies the stream ids a recoverSession request carries: the
   * streams being published, and the call streams being received with their m-section mids.
   */
  setRecoverSessionParams(provider: () => RecoverSessionParams) {
    this.recoverSessionParams = provider;
  }

  /**
   * True while the session is lost and the SDK is reconnecting it for the application, until the
   * peers are rebuilt. Not once the application has disconnected: the attempts that go on then only
   * deliver its leave, and for the application the session is over.
   */
  get isRecovering(): boolean {
    return (this.state === "recovering" || this.state === "rebuilding") && !this.leaveRequested;
  }

  /**
   * How many times disconnect() has been called on this instance. A batch of application callbacks
   * stops when it changes: once the application has disconnected, it hears nothing more about that session.
   */
  get disconnectCount(): number {
    return this.disconnectRequests;
  }

  /** Identifies the current socket; it changes whenever that socket is replaced or dropped. */
  get socketId(): number {
    return this.socketGeneration;
  }

  /** True between a recovered session and both of its new peer connections being connected. */
  get isRebuilding(): boolean {
    return this.state === "rebuilding";
  }

  /**
   * Report a loss detected outside the websocket (missed gateway heartbeats, a failed peer
   * connection, peers that could not be built). Ignored unless the session is established or its
   * peers are being rebuilt after a recovery.
   */
  reportConnectionLost(reason: string) {
    if ((this.state !== "connected" && this.state !== "rebuilding") || !this.ws) {
      return;
    }
    this.socketLost(this.ws, reason);
  }

  /**
   * The session could not be set up on the socket whose setup was answered: its peer connections
   * could not be built from the answer's offers, with no loss and no close. connect() rejects with one
   * terminal CONNECT_FAILED error, which onError gets too. The gateway has a session for this device,
   * so it is ended with a leave, which releases the endpoint at once. Nothing is retried.
   */
  setupFailed(reason: string) {
    if (this.state !== "connected" || !this.ws) {
      return;
    }
    const error = new BandwidthRtcError(`Session setup failed: ${reason}`, { code: BandwidthRtcErrorCode.CONNECT_FAILED, terminal: true });
    this.endFailedSetup(this.connectWaiter, error, true);
  }

  /** The recovered session's peer connections are both connected: the recovery is complete. */
  recoveryComplete() {
    if (this.state !== "rebuilding") {
      return;
    }
    logger.info(`Recovery complete after ${this.recoveryAttempt} recovery connect(s) in this session`);
    this.state = "connected";
    this.settleSessionWaiters();
  }

  // Settles connect() calls made while reconnecting: resolved when the session is back, rejected otherwise
  private settleSessionWaiters(error?: Error) {
    const waiters = this.sessionWaiters;
    this.sessionWaiters = [];
    for (const waiter of waiters) {
      if (error) {
        waiter.reject(error);
      } else {
        waiter.resolve();
      }
    }
  }

  private websocketUrl(recoverAttempt?: number): string {
    const recover = recoverAttempt ? `&recover=${recoverAttempt}` : "";
    return `${this.rtcOptions!.websocketUrl}?client=node&sdkVersion=${sdkVersion}&uniqueId=${this.uniqueDeviceId}${recover}&endpointToken=${this.authParams!.endpointToken}`;
  }

  private forwardGatewayEvents(ws: JsonRpcClient) {
    ws.on("sdpOffer", (event: any) => {
      this.emit("sdpOffer", event);
    });

    ws.on("established", (event: any) => {
      this.emit("established", event);
    });
  }

  private handleReady(readyMetadata: ReadyMetadata) {
    logger.debug("Websocket ready", readyMetadata);
    if (this.readyReported) {
      logger.debug("Gateway ready again on the same session; not reported again");
      return;
    }
    this.readyReported = true;
    this.emit("ready", readyMetadata);
  }

  /** The gateway accepted the session on this socket. From here a lost socket is recovered. */
  private sessionEstablished(ws: JsonRpcClient) {
    this.clearSetupRetryTimer();
    this.state = "connected";
    this.watchSocket(ws);
  }

  // Pings the gateway over the socket; no reply means the connection is lost
  private watchSocket(ws: JsonRpcClient) {
    // The SDK owns reconnecting from here on: recovery needs a recover=N URL per attempt,
    // which rpc-websockets' own reconnect (same URL every time) cannot send.
    ws.setAutoReconnect(false);
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
    }
    this.pingInterval = setInterval(() => {
      ws.call("ping", {}).catch((err) => {
        // No reply means the connection is dead even though the socket still
        // looks open, e.g. a NAT or load balancer silently dropped it.
        if (err instanceof RpcTimeoutError && this.ws === ws) {
          this.socketLost(ws, "ping timed out");
        } else {
          logger.debug("ping failed", err);
        }
      });
    }, 60000);
  }

  /** A socket was lost or failed. Only the current socket counts; a late event from an old one is ignored. */
  private socketLost(ws: JsonRpcClient, reason: string, closeCode?: number) {
    if (ws !== this.ws) {
      return;
    }
    if (closeCode !== undefined && TERMINAL_CLOSE_CODES.has(closeCode)) {
      this.closeSocket();
      this.endSession(
        new BandwidthRtcError(`Connection closed by the gateway with code ${closeCode}`, { code: BandwidthRtcErrorCode.CONNECTION_CLOSED, terminal: true }),
      );
      return;
    }
    this.connectionLost(reason);
  }

  /**
   * The one entry point for losing the connection without the application asking for it.
   * What happens depends on where the connection is:
   * - connected: start recovering, with the first attempt at once.
   * - recovering, or rebuilding the peers after a recovered answer: that attempt failed, whatever
   *   the reason, a refusal by the gateway included. Pause, then start another while the window is
   *   open; once it has closed, the session ends for good. It ends at once, with no pause, when the
   *   window has already closed (an attempt open at its end then failed), or with giveUp: the window
   *   ended before the attempt's socket opened.
   */
  private connectionLost(reason: string, giveUp: boolean = false) {
    // closeSocket() rejects the requests still waiting on the lost socket, and the state is set to
    // recovering below. Keep the two in one synchronous turn: the owner tells a loss from the
    // application's disconnect() by the state it reads when such a rejection reaches it (see
    // BandwidthRtc.lostToRecovery), and rejections arrive only after this turn.
    this.closeSocket();
    this.clearRecoveryTimers();
    switch (this.state) {
      case "connected": {
        const windowMs = this.rtcOptions?.recoveryWindowMs ?? DEFAULT_RECOVERY_WINDOW_MS;
        logger.warn(`Connection lost (${reason}); recovering for up to ${windowMs}ms`);
        this.state = "recovering";
        // The attempt count is not reset: it runs for the whole session
        this.recoveryDeadline = Date.now() + windowMs;
        // The setup was answered but the first ready never came on that socket: connect() settles
        // with this recovery's outcome, like a connect() made while recovering
        if (this.connectWaiter) {
          this.sessionWaiters.push(this.connectWaiter);
          this.connectWaiter = undefined;
        }
        this.emit("connectionLost", reason);
        this.startRecoveryAttempt();
        return;
      }
      case "recovering":
      case "rebuilding": {
        this.state = "recovering";
        logger.info(`Recovery attempt ${this.recoveryAttempt} failed: ${reason}`);
        // An attempt that outlived the window (its socket was open when the window ended) and then
        // failed leaves nothing to wait for: no attempt may start any more
        if (giveUp || Date.now() >= this.recoveryDeadline) {
          this.recoveryFailed(reason);
          return;
        }
        const intervalMs = this.rtcOptions?.recoveryAttemptIntervalMs ?? DEFAULT_RECOVERY_ATTEMPT_INTERVAL_MS;
        this.attemptPauseTimer = setTimeout(() => {
          this.attemptPauseTimer = undefined;
          // The window bounds when a new attempt may start
          if (Date.now() < this.recoveryDeadline) {
            this.startRecoveryAttempt();
          } else {
            this.recoveryFailed(reason);
          }
        }, intervalMs);
        return;
      }
      default:
        return;
    }
  }

  private startRecoveryAttempt() {
    this.recoveryAttempt++;
    const attempt = this.recoveryAttempt;
    logger.info(`Recovery attempt ${attempt}`);
    const ws = this.openSocket(attempt);
    // A socket still not open when the window ends is abandoned, so a hung handshake cannot hold the
    // terminal error back. Once the socket is open the attempt is never cut short.
    this.recoveryWindowTimer = setTimeout(() => {
      this.recoveryWindowTimer = undefined;
      if (this.ws === ws) {
        this.connectionLost(`attempt ${attempt} had not connected when the recovery window ended`, true);
      }
    }, this.recoveryDeadline - Date.now());
    ws.on("open", async () => {
      if (this.recoveryWindowTimer) {
        clearTimeout(this.recoveryWindowTimer);
        this.recoveryWindowTimer = undefined;
      }
      // autoAccept is the value this session's setMediaPreferences carried, so the gateway reads the
      // same value whichever request it gets; an older gateway ignores it.
      const params = { attempt, autoAccept: this.autoAccept, ...this.recoverSessionParams() };
      logger.debug(`Calling "recoverSession"`, params);
      let result: RecoverSessionResult;
      try {
        result = (await ws.call("recoverSession", params)) as RecoverSessionResult;
      } catch (err: any) {
        if (this.ws !== ws) {
          return;
        }
        if (isMethodNotFound(err)) {
          await this.setUpWithoutRecovery(ws, attempt);
          return;
        }
        // A timeout, a lost socket, or any other error reply: a failed attempt, retried while the
        // window is open
        this.connectionLost(`recoverSession failed: ${err?.message ?? err}`);
        return;
      }
      if (this.ws !== ws) {
        return;
      }
      if (result?.recovered !== true) {
        // A refusal is a failed attempt too: the gateway that takes the next one may recover it
        this.connectionLost(`gateway answered ${result?.reason ?? "cannotRecover"}`);
        return;
      }
      // The gateway brings back the streams it still has. A session it could not find is answered
      // the same way with none: the calls the application holds end, and the session goes on.
      logger.info(`Session recovered on attempt ${attempt}; rebuilding the peer connections`);
      this.rebuildOn(ws, result);
    });
  }

  /**
   * The gateway on this attempt's socket does not know recoverSession: it is from before session
   * recovery. The session is set up there the ordinary way, as the same device, and carries on like
   * a recovery that brought back no stream: the calls the application holds end, and nothing else
   * changes for it. If that setup fails, the attempt has failed.
   */
  private async setUpWithoutRecovery(ws: JsonRpcClient, attempt: number) {
    if (this.leaveRequested) {
      // The application has left. On a gateway from before recovery this connection has no session
      // to leave (the old one ended with its socket), so it is closed with no leave, and the attempts
      // stop.
      this._disconnect(false);
      return;
    }
    logger.info(`Attempt ${attempt}: the gateway does not know recoverSession; setting the session up again on this connection`);
    let preferencesResponse: SetMediaPreferencesWebRtcResponse;
    try {
      preferencesResponse = (await this.setMediaPreferences()) as SetMediaPreferencesWebRtcResponse;
    } catch (err: any) {
      if (this.ws !== ws) {
        return;
      }
      this.connectionLost(`setMediaPreferences after recoverSession was not known failed: ${err?.message ?? err}`);
      return;
    }
    if (this.ws !== ws) {
      return;
    }
    this.rebuildOn(ws, { ...preferencesResponse, recovered: true });
  }

  /** The gateway answered on this socket: rebuild the peer connections from its offers. */
  private rebuildOn(ws: JsonRpcClient, result: RecoverSessionResult) {
    this.socketAwaitingRecovery = null;
    if (this.leaveRequested) {
      this._disconnect(true);
      return;
    }
    // Not connected yet: the recovery completes when the owner reports both new peers connected
    this.state = "rebuilding";
    this.watchSocket(ws);
    this.emit("recovered", result);
  }

  /**
   * The recovery did not succeed: the window closed with every attempt failed. The session ends for
   * good with one terminal error. The SDK does not connect as a new
   * device; whether to start a new session is the application's call.
   */
  private recoveryFailed(reason: string) {
    this.endSession(
      new BandwidthRtcError(`Connection lost and could not be recovered: ${reason}`, { code: BandwidthRtcErrorCode.CONNECTION_LOST, terminal: true }),
    );
  }

  /**
   * Open a socket for recovery attempt recoverAttempt (sent as recover=N). The SDK makes every
   * retry itself, so rpc-websockets' reconnect is off. A socket that never opens reports only
   * "error"; one that opened reports "close".
   */
  private openSocket(recoverAttempt: number): JsonRpcClient {
    const url = this.websocketUrl(recoverAttempt);
    logger.debug(`Connecting to ${redactToken(url)}`);
    const ws = new JsonRpcClient(url, {
      autoconnect: true,
      reconnect: false,
    });
    this.ws = ws;
    this.socketGeneration++;
    this.socketAwaitingRecovery = ws;
    this.forwardGatewayEvents(ws);
    ws.on("ready", (readyMetadata: ReadyMetadata) => {
      // The session's first gateway ready was lost with its setup socket, so this one is the
      // session's ready. Not once the application has disconnected.
      if (!this.readyReported && !this.leaveRequested && this.ws === ws) {
        this.handleReady(readyMetadata);
        return;
      }
      // A recovered session is the same session: the application saw its ready already
      logger.debug(`Gateway ready on recovery attempt ${recoverAttempt}; not reported again`, readyMetadata);
    });
    ws.on("error", (error: ErrorEvent) => this.socketLost(ws, `websocket error: ${error?.message}`));
    ws.on("close", (code: number) => this.socketLost(ws, `websocket closed with code ${code}`, code));
    return ws;
  }

  /**
   * The session ended for good without the application asking. Tell the owner its calls ended
   * and why, unless the application had already asked to disconnect.
   */
  private endSession(error: Error) {
    const notify = !this.leaveRequested;
    logger.error(error.message);
    // A connect() still waiting for the gateway's first ready (the setup was answered, then the
    // gateway closed the session for good) rejects with the same error the application gets on onError
    const connectWaiter = this.connectWaiter;
    this.connectWaiter = undefined;
    connectWaiter?.reject(error);
    this.settleSessionWaiters(error);
    this.state = "ending";
    const socket = this.socketGeneration;
    const disconnects = this.disconnectRequests;
    if (notify) {
      // With the error the application is about to get, for anything still waiting on the session
      this.emit("sessionEnded", error);
    }
    // The application's stream callbacks run inside that event. A disconnect() made there has
    // already ended the session, and the application hears nothing more about it, even if it then
    // called connect() as well.
    const disconnectedByApp = this.disconnectRequests !== disconnects;
    // A connect() made there has already torn this session down and started a new one, which this
    // teardown must leave alone.
    if (this.socketGeneration === socket) {
      this._disconnect(false);
    }
    if (notify && !disconnectedByApp) {
      this.emit("fatalError", error);
    }
  }

  // Drops the current socket without a leave. The session itself is not ended here.
  private closeSocket() {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
    }
    if (!this.ws) {
      return;
    }
    // Stop auto-reconnect BEFORE closing. connect() constructs the first client with
    // `reconnect: true, max_reconnects: 0` (unlimited), and rpc-websockets
    // only skips reconnecting when the close code is exactly 1000 — so any
    // other code (notably 1001/StatusGoingAway, which the gateway sends
    // whenever it wants the device to come back) puts the client into an
    // endless reconnect loop. That loop outlives this disconnect: because
    // removeAllListeners() has already run, the reconnected socket has no
    // "open" handler, so it never calls setMediaPreferences, never creates
    // peer connections, and never answers the heartbeat — an inert
    // connection on the gateway that nothing on either side reaps.
    //
    // That client keeps reconnect on only until the session is established
    // (sessionEstablished turns it off); a socket dropped before then still
    // needs it off here.
    try {
      this.ws.setAutoReconnect(false);
    } catch (err) {
      logger.error("Error disabling auto-reconnect", err);
    }
    // A reconnect may already be scheduled (e.g. after a 1001), which
    // setAutoReconnect(false) does not cancel.
    clearTimeout((this.ws as any).reconnect_timer_id);
    this.ws.removeAllListeners();
    // Every request still waiting on this socket fails now, with the not-connected error: a session's
    // end, or a socket replaced by a reconnection, ends them. close() below only starts the closing
    // handshake, and on a dead network the browser may not report the close (which would fail them)
    // for a long time, while an offer's reply can be awaited under a lock. Nothing is retried, and
    // nothing waiting here is ever written on another socket.
    this.ws.failPendingCalls((method) => new BandwidthRtcError(`Cannot call "${method}": not connected`));
    // rpc-websockets drops its socket as soon as the server closes it, so there is
    // nothing left to close on a server-initiated disconnect.
    if ((this.ws as any).socket) {
      try {
        this.ws.close();
      } catch (err) {
        logger.error(err);
      }
    }
    this.ws = null;
    this.socketGeneration++;
    this.socketAwaitingRecovery = null;
  }

  private _disconnect(notifyLeave: boolean) {
    logger.debug("Disconnecting websocket");
    // A session between recovery attempts has no socket but is still a session to end
    const hadSession = this.ws !== null || this.state !== "idle";
    if (this.ws) {
      if (notifyLeave && this.socketOpen) {
        try {
          // notify() reports a socket that is already closing by rejecting, not by throwing
          this.ws.notify("leave").catch((err: any) => logger.error("Error calling `leave`", err));
        } catch (err) {
          logger.error("Error calling `leave`", err);
        }
      }
    }
    // Every ended session stops the batcher, including one that ends between recovery attempts,
    // with no socket. The final batch goes out only on an open socket.
    if (hadSession && this.diagnosticsBatcher) {
      try {
        this.diagnosticsBatcher.shutdown();
        const finalDiagnostics = this.diagnosticsBatcher.getDiagnostics();
        this.sendDiagnostics(finalDiagnostics);
      } catch (err) {
        logger.error("Error sending diagnostics... websocket may be disconnected", err);
      }
    }
    this.closeSocket();
    this.clearRecoveryTimers();
    this.clearSetupRetryTimer();
    this.state = "idle";
    this.leaveRequested = false;
    // How a connect() whose socket closed before its first ready settles is unchanged here
    this.connectWaiter = undefined;
    this.settleSessionWaiters(new BandwidthRtcError("Disconnected before the session was re-established"));
    // Last, so a throwing listener cannot leave the teardown above half done
    if (hadSession) {
      this.emit("disconnected");
    }
  }

  disconnect() {
    this.disconnectRequests++;
    // A connect() still waiting, for the gateway's first ready or for a recovery to bring the session
    // back, rejects now with the not-connected error: the application has ended that session. Not
    // reported on onError, and the teardown below is unchanged.
    const notConnected = new BandwidthRtcError("Not connected: disconnected");
    const connectWaiter = this.connectWaiter;
    this.connectWaiter = undefined;
    connectWaiter?.reject(notConnected);
    this.settleSessionWaiters(notConnected);
    if (this.state === "recovering") {
      // Delivered as a proper leave once the session is back, so the gateway ends it at once
      // instead of holding it for a recovery that will not come. The attempts go on quietly inside
      // what is left of the window; a connect() by the application stops them and starts a new
      // session.
      logger.info("Disconnect requested while recovering; leaving once the session is back");
      this.leaveRequested = true;
      return;
    }
    // Connected, or back on a socket whose peers are still being rebuilt: leave on it now
    this._disconnect(true);
  }

  requestOutboundConnection(id: string, type: EndpointType): Promise<OutboundConnectionResult> {
    logger.debug(`Calling "requestOutboundConnection"`, { id: id, type: type });
    return this.call("requestOutboundConnection", {
      id: id,
      type: type,
    }) as Promise<OutboundConnectionResult>;
  }

  hangupConnection(endpoint: string, type: EndpointType): Promise<HangupResult> {
    logger.debug(`Calling "hangupConnection"`, { endpoint: endpoint, type: type });
    return this.call("hangupConnection", {
      endpoint: endpoint,
      type: type,
    }) as Promise<HangupResult>;
  }

  acceptStream(): Promise<void> {
    logger.debug(`Calling "acceptStream"`);
    return this.call("acceptStream", {}) as Promise<void>;
  }

  declineStream(): Promise<void> {
    logger.debug(`Calling "declineStream"`);
    return this.call("declineStream", {}) as Promise<void>;
  }

  offerSdp(peerType: string, sdpOffer: string): Promise<SdpAnswer> {
    logger.debug(`Calling "offerSdp"`, { sdpOffer: sdpOffer, peerType: peerType });
    return this.call("offerSdp", { sdpOffer: sdpOffer, peerType: peerType }) as Promise<SdpAnswer>;
  }

  answerSdp(sdpAnswer: string, peerType: string): Promise<void> {
    logger.debug(`Calling "answerSdp"`, { sdpAnswer: sdpAnswer });
    return this.call("answerSdp", {
      peerType: peerType,
      sdpAnswer: sdpAnswer,
    }) as Promise<void>;
  }

  // With no socket there is nobody to answer: reject rather than resolve as if it succeeded
  private call(method: string, params: object): Promise<unknown> {
    // After a disconnect() during a recovery the socket, if any, is a recovery attempt kept only to
    // deliver the leave: nothing of the application's goes out on it
    if (!this.ws || this.leaveRequested) {
      return Promise.reject(new BandwidthRtcError(`Cannot call "${method}": not connected`));
    }
    return this.ws.call(method, params);
  }

  // Stops the pause before the next recovery attempt, and the window's watch on an attempt's socket
  private clearRecoveryTimers() {
    if (this.attemptPauseTimer) {
      clearTimeout(this.attemptPauseTimer);
      this.attemptPauseTimer = undefined;
    }
    if (this.recoveryWindowTimer) {
      clearTimeout(this.recoveryWindowTimer);
      this.recoveryWindowTimer = undefined;
    }
  }

  private clearSetupRetryTimer() {
    if (this.setupRetryTimer) {
      clearTimeout(this.setupRetryTimer);
      this.setupRetryTimer = undefined;
    }
  }

  // rpc-websockets clears its ready flag synchronously when the socket closes, but only
  // emits "close" on the next tick, so anything sent from the close handler would fail.
  private get socketOpen(): boolean {
    return Boolean((this.ws as any)?.ready);
  }

  // The batcher's timer belongs to the client, not to a socket. A batch due while a recovery attempt's
  // socket waits for its recoverSession answer is dropped, like one due with no socket open.
  private sendDiagnostics(diagnostics: Diagnostics): Promise<void> {
    if (!this.socketOpen || this.ws === this.socketAwaitingRecovery) {
      return Promise.resolve();
    }
    logger.debug(`Calling "deviceDiagnostics"`);
    return this.ws?.notify("deviceDiagnostics", diagnostics).catch((err: any) => {
      logger.error("Error sending diagnostics", err);
    }) as Promise<void>;
  }
}

export default Signaling;
