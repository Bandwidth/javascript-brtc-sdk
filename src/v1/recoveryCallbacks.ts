import logger from "../logging";
import { RtcStream } from "../types";

/**
 * Calls an application callback, if it set one. Every application callback is called through here.
 * A callback that throws must not stop the SDK's work around it (applying an offer, the other streams
 * of the same offer, the rest of a recovery's batch, the session's terminal end), and its error must
 * not escape into the browser's event or timer that called it, so it is logged at error level and the
 * call returns normally.
 */
export function callApp<A extends unknown[]>(name: string, callback: ((...args: A) => void) | undefined, ...args: A) {
  if (!callback) {
    return;
  }
  try {
    callback(...args);
  } catch (err) {
    logger.error(`The application's ${name} callback threw`, err);
  }
}

/**
 * One batch of application callbacks delivered together: a recovery's completion, or the session's
 * terminal end. The application may call disconnect() from inside one of them; from then on it hears
 * nothing more about that session, so the batch stops. The caller checks stopped before each step.
 */
export class CallbackBatch {
  private readonly disconnectsAtStart: number;

  constructor(private readonly disconnectCount: () => number) {
    this.disconnectsAtStart = disconnectCount();
  }

  /** The application called disconnect() since the batch started: deliver nothing more of it. */
  get stopped(): boolean {
    return this.disconnectCount() !== this.disconnectsAtStart;
  }

  /** Calls one callback of the batch; one that throws does not skip the rest of the batch. */
  call<A extends unknown[]>(name: string, callback: ((...args: A) => void) | undefined, ...args: A) {
    callApp(name, callback, ...args);
  }
}

/**
 * The application callbacks that wait for a recovery's outcome while the session is being recovered.
 * This orders callbacks only; nothing the application asks for is kept.
 *
 * - A call first offered while the session is being recovered: its offer is applied and answered when
 *   it arrives, and only its onStreamAvailable announcement waits (hold). It is delivered once the
 *   recovery completes, after onReconnected, so an action the application makes from inside it is
 *   sent. It is dropped, with no onStreamUnavailable, if its stream ends first, the attempt it came in
 *   fails, the recovery fails or the application disconnects: the application never heard of it.
 * - A call the application holds that ended while the session is being recovered (streamEnded): its
 *   onStreamUnavailable comes with the recovery's outcome, the completion batch or the terminal end.
 * - The rebuild could not re-publish a published stream (holdError): the application is told once the
 *   recovery completes, at the end of the completion batch, after onReconnected (the session is back,
 *   then this stream could not be restored). It is dropped if the attempt fails (the next one
 *   re-publishes again), the recovery ends for good (only the terminal error is reported) or the
 *   application disconnects.
 *
 * disconnectCount reads how many times the application has called disconnect(); a batch stops when it
 * changes.
 */
export class RecoveryCallbacks {
  // Held announcements, keyed by stream id, in arrival order
  private held: Map<string, RtcStream> = new Map();
  private ended: MediaStream[] = [];
  // The rebuild's re-publish failure, for the end of the completion batch
  private error?: Error;

  constructor(private readonly disconnectCount: () => number) {}

  /** Holds the announcement of a call first offered during the recovery. */
  hold(streamId: string, announcement: RtcStream) {
    this.held.set(streamId, announcement);
  }

  /** Drops the held announcement of streamId; true if there was one. */
  dropHeld(streamId: string): boolean {
    return this.held.delete(streamId);
  }

  /** The stream ids of every held announcement, which are dropped. */
  dropAllHeld(): string[] {
    const streamIds = [...this.held.keys()];
    this.held.clear();
    return streamIds;
  }

  /** A call stream the application holds ended during the recovery. */
  streamEnded(appStream: MediaStream) {
    this.ended.push(appStream);
  }

  /** Holds the error of a re-publish the rebuild could not make, for the end of the completion batch. */
  holdError(error: Error) {
    this.error = error;
  }

  /** Drops a held re-publish error: the attempt it came in failed. */
  dropError() {
    this.error = undefined;
  }

  /** Takes what is waiting, for the recovery's outcome to deliver, and starts over empty. */
  take(): { held: Map<string, RtcStream>; ended: MediaStream[]; error?: Error } {
    const waiting = { held: this.held, ended: this.ended, error: this.error };
    this.held = new Map();
    this.ended = [];
    this.error = undefined;
    return waiting;
  }

  /** Forgets everything waiting: the session is over for the application. */
  clear() {
    this.held.clear();
    this.ended = [];
    this.error = undefined;
  }

  /** Starts a batch of callbacks, which stops once the application calls disconnect(). */
  batch(): CallbackBatch {
    return new CallbackBatch(this.disconnectCount);
  }
}
