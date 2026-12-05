# BandwidthRTC Node SDK Documentation

## Initialize the BandwidthRTC Node SDK

```javascript
import BandwidthRtc from "bandwidth-rtc";

const bandwidthRtc = new BandwidthRtc();
```

## API Methods

### connect

- Params:
  - authParams: the device token to connect with
  - options: optional SDK settings (can be omitted)
    - websocketUrl: override the default Bandwidth RTC connection url (this should not generally be needed)
- Description: connect device to the Bandwidth RTC platform. What `connect()` does when the connection fails before or after the session is set up is described in [Session recovery](#session-recovery).

```javascript
await bandwidthRtc.connect({
  deviceToken: deviceToken,
});
```

### publish

- Params:
  - input: the input to publish; this can be an instance of:
    - mediaStream: An already existing media stream such as a screen share
      - Type: MediaStream
- Return:
  - rtcStream: a media stream with the supplied media stream constraints
    - Type: RtcStream
- Description: publish media

#### Publish with default settings:

```javascript
let rtcStream: RtcStream = await bandwidthRtc.publish();
```

#### Publish audio only

#### Publish with customized constraints

```javascript
const mediaConstraints: MediaStreamConstraints = {
  audio: {
    autoGainControl: true,
    channelCount: 1,
    deviceId: "default",
    echoCancellation: true,
    latency: 0.01,
    noiseSuppression: true,
    sampleRate: 48000,
    sampleSize: 16,
  }
};
let microphoneStream = await navigator.mediaDevices.getUserMedia(mediaConstraints);
let sourceNode = audioContext.createMediaStreamSource(microphoneStream);
let rtcStream: RtcStream = await bandwidthRtc.publish(mediaConstraints);
```

#### Publish with existing media stream

```javascript
let screenShare = await navigator.mediaDevices.getDisplayMedia({
  video: true,
});
let rtcStream: RtcStream = await bandwidthRtc.publish(screenShare);
```

Please see the following resources for more information on MediaStreamConstraints and MediaTrackConstraints that can be specified here:

- https://developer.mozilla.org/en-US/docs/Web/API/MediaStreamConstraints
- https://developer.mozilla.org/en-US/docs/Web/API/MediaTrackConstraints

### disconnect

- Description: disconnect device from the Bandwidth RTC platform

### DTMF

- Description: send DTMF tones via the browser's native `RTCDTMFSender` (RFC 4733). Tones are forwarded as telephone-event RTP packets by the Bandwidth gateway.
- Params:
  - tone: the digits to send, as a string, chosen from the set of valid DTMF characters [0-9,*,#,A-D,\,]
  - streamId (optional): the stream to send the tone on; defaults to all published streams
  - duration (optional): tone duration in milliseconds, between 40 and 6000 (default: 100)
  - interToneGap (optional): gap between tones in milliseconds, minimum 30 (default: 70)

```javascript
bandwidthRtc.sendDtmf("3");
bandwidthRtc.sendDtmf("313,3211*#");
bandwidthRtc.sendDtmf("5", undefined, 200, 100); // 200ms tone, 100ms gap
```

### getCallStats

- Description: returns a `CallStatsSnapshot` parsed from native WebRTC stats. Pass the previous snapshot to get `inboundBitrate`/`outboundBitrate` (bits/s).
- Fields: `packetsReceived`, `packetsLost`, `bytesReceived`, `jitter`, `audioLevel`, `packetsSent`, `bytesSent`, `roundTripTime`, `codec`, `inboundBitrate`, `outboundBitrate`, `timestamp` (seconds)
- Per peer connection: `publishPeer` and `subscribePeer`, each with audio RTP `packetsSent`, `bytesSent`, `packetsReceived`, `bytesReceived`. The publish peer normally only sends and the subscribe peer normally only receives.
- RTCP data from the remote receiver: `remoteFractionLost`, `remoteJitter`, `rtcpRoundTripTime`. These are 0 until the first receiver report arrives.
- With several audio streams, packet and byte counts are summed; jitter, loss, round trip time and audio level show the highest stream
- Debug log: while connected, a snapshot is logged every 5 minutes, and a final one when the call ends (disconnect, fatal error, or the signaling socket closing for good). While in a call (a subscribe stream is available), a snapshot is also logged every 10 seconds under "In-call stats", with a final one when the call ends. The two traces run independently and may log at the same time

## Event Listeners

If one of your callbacks (any `on...` listener, including `onDtmfSent`, or the audio level handler given to `publish`) throws, the SDK logs the error and carries on with its own work. The error no longer shows as an uncaught error on the page.

### onStreamAvailable

- Description: called when a media stream is available to attach to the UI. This will be called for every independent stream presented to the Participant, meaning that if a new remote Participant is added to a subscribed Session a new stream will be made available to the browser, and will need to be presented to the UI for consumption by the user.
- A call first offered while the session reconnects is announced once the session has reconnected, after `onReconnected` (see [Session recovery](#session-recovery)), so an `acceptStream()` made from inside this callback is sent.

```javascript
bandwidthRtc.onStreamAvailable((event) => {
  console.log(
    `A stream is available with streamId=${event.mediaStream.id}, its media types are ${event.mediaTypes} and the stream itself is ${event.mediaStream}`,
  );
});
```

### onStreamUnavailable

- Description: called when a media stream is now unavailable and should be removed from the UI

```javascript
bandwidthRtc.onStreamUnavailable((event) => {
  console.log(
    `The stream with streamId=${event.mediaStream.id} is now unavailable and should be removed from the UI because the media is likely to freeze imminently.`,
  );
});
```

### onStreamRecovered

- Description: called once per call stream that survived a lost connection (see [Session recovery](#session-recovery)), after the new remote track is inside it. The `MediaStream` the application received on `onStreamAvailable` stays valid and keeps its id (`streamId`): the SDK swaps the new remote track into it, so an `<audio>` or `<video>` element playing it needs nothing. Remote track ids change; `trackIds` maps each old id to the new one.
- Rebind here anything you built from a **track** rather than from the stream: a `MediaStreamTrack` you kept, a `new MediaStream([track])`, or a Web Audio source node. The old track has ended (its `ended` event fires during a recovery), so do not use a track's `ended` event to detect the end of a call: `onStreamUnavailable` is that signal.

```javascript
bandwidthRtc.onStreamRecovered((event) => {
  console.log(`Stream ${event.streamId} recovered`, event.trackIds);
  // Only needed for an app that built something from the track itself:
  audioAnalyser.rebind(event.mediaStream.getAudioTracks()[0]);
});
```

### onReconnecting and onReconnected

The **session** reconnects (`onReconnecting`, `onReconnected`); a **call stream** is recovered (`onStreamRecovered`).

- `onReconnecting`: called with no arguments once per loss of the connection, when the SDK starts reconnecting (see [Session recovery](#session-recovery)), however many attempts that takes. Until the session has reconnected, every action fails at once with `Not connected: recovering`.
- `onReconnected`: called with no arguments once the session has reconnected, also when no call survived the outage. By then each call stream that ended during the outage has had its `onStreamUnavailable`, and each that survived its `onStreamRecovered`; a call first offered during the outage gets its `onStreamAvailable` right after. Actions made from here on, including from inside this callback, are sent.
- If the session cannot be reconnected, `onReconnected` is not called: `onError` reports the terminal `CONNECTION_LOST`. Neither is called after `disconnect()`, and neither on `connect()`.

```javascript
bandwidthRtc.onReconnecting(() => showBanner("Reconnecting..."));
bandwidthRtc.onReconnected(() => hideBanner());
```

### onError

- Description: called with a `BandwidthRtcError` when something goes wrong that the application should know about. When `connect()` fails for a reason reported here, it rejects with this same error object.
  - `error.terminal` is `true` when the session has ended and the SDK will not reconnect; call `connect()` to start again. Call streams have already been reported on `onStreamUnavailable`. It is `false` when the session is still up.
  - `error.code` says what happened:
    - `CONNECTION_LOST` (terminal): the connection was lost and could not be re-established.
    - `CONNECTION_CLOSED` (terminal): the gateway closed the session with a code that ends it.
    - `CONNECT_FAILED` (terminal): `connect()` could not set the session up.
    - `REPUBLISH_FAILED` (not terminal): re-publishing local media after a reconnect failed; the session is up but does not send that media. It comes after `onReconnected`.

```javascript
bandwidthRtc.onError((error) => {
  if (error.terminal) {
    console.error("Session ended", error.code, error);
  } else {
    console.warn("Session degraded", error.code, error);
  }
});
```

## Session recovery

When the connection to the gateway is lost and the application did not ask for it, the SDK reconnects to the same session, so a call survives with a short gap in media. This covers a network change (Wi-Fi to cellular), a brief loss of connectivity, and a gateway restart.

- A loss is: the websocket closing for any reason or dying with no close frame, no gateway heartbeat on a peer connection for `heartbeatTimeoutMs`, or a peer connection failing.
- The SDK makes one attempt at a time, always as the same device, with a pause of `recoveryAttemptIntervalMs` between a failed attempt and the next one, for up to `recoveryWindowMs` after the loss (about 60 attempts with the defaults).
- On success the SDK builds new peer connections. Published streams keep their captured tracks (no new `getUserMedia`), and call streams continue in the same `MediaStream` objects, with no second `onStreamAvailable`. A call that ended during the outage is reported on `onStreamUnavailable`. If the gateway no longer had the session, it sets up a new one for the same device and brings back no calls: each call stream is reported on `onStreamUnavailable` and the session goes on, with no error. The same happens on a gateway from before session recovery, which does not know `recoverSession`: the SDK sets the session up again on that connection, as the same device.
- The SDK calls `onReconnecting` when it starts reconnecting, and `onReconnected` once the session is back. At that point the application hears, in this order: `onStreamUnavailable` for each call that ended during the outage and `onStreamRecovered` for each that survived, then `onReconnected`, then `onStreamAvailable` for each call first offered during the outage. A call offered and ended within the outage is never announced.
- If no attempt succeeds within `recoveryWindowMs` (an attempt the gateway refuses is a failed attempt), the SDK reports each call stream on `onStreamUnavailable`, calls `onError` once with a terminal `CONNECTION_LOST`, and stops. It never connects as a new device on its own; the application may call `connect()` again.
- Nothing is queued while the SDK is reconnecting. `hangupConnection`, `requestOutboundConnection`, `acceptStream`, `declineStream` and `publish` reject at once with a `BandwidthRtcError` whose message is `Not connected: recovering`, and are never sent; `sendDtmf` plays nothing and logs a warning. Call again once the session is back. `unpublish` stops the local media at once. `disconnect` returns at once and stops local media; the application hears nothing more about that session. The SDK keeps trying quietly, inside what is left of `recoveryWindowMs`, only to send the gateway a leave; a `connect()` made meanwhile stops that and starts a new session.
- A `publish()` already in progress inside the SDK when the connection is lost depends on whether its offer had gone out:
  - Not yet (waiting for the microphone, the publish lock or its offer): it fails the same way and is never sent. Its request goes out only on the connection it started on, so if the session is already back (or over) when its wait ends, it fails with `Cannot call "offerSdp": not connected`.
  - Already sent, its answer lost with the connection: this is the one request the SDK carries across a loss. The stream stays published, the reconnection presents and republishes it, and `publish()` completes with that stream once the session is back. It fails with the terminal error if the session cannot be recovered, and with `Cannot call "offerSdp": not connected` if the application calls `disconnect()` first.
  - Whenever such a `publish()` fails, it leaves nothing published, and media the SDK captured for it is stopped. An `unpublish()` always succeeds locally, whatever the connection is doing: one still waiting for the publish connection when the connection is lost resolves with its local release, its request is never sent, and the reconnected session does not include those streams.
- A `publish()` still in progress when the application calls `disconnect()`, before its offer was sent (waiting for the microphone, the publish lock or its offer) or while its answer is applied, fails with a `BandwidthRtcError` whose message is `Publish failed: disconnect() was called while publishing`, and leaves nothing published. One whose offer was sent and still waits for its answer fails with `Cannot call "offerSdp": not connected`, like every request waiting for its reply, and so does a `publish()` already kept across a loss (above).
- A `publish()` still in progress when the session ends for good (the gateway's final close, `onError` with a terminal error), at whatever step, fails with that same terminal error and leaves nothing published; media the SDK captured for it is stopped.
- `connect()` called while the SDK is reconnecting starts nothing new: it resolves when the session is back and rejects if the session ends.
- A `connect()` still waiting, for the gateway's first `ready` or for a reconnection, when the application calls `disconnect()` rejects at once with a `BandwidthRtcError` whose message is `Not connected: disconnected`. Nothing is reported on `onError`. (The released SDK left that promise pending.)
- Before the gateway has answered the session setup, nothing is recovered yet. `connect()` retries on its own, about once a second, a connection the gateway closes with code 1001 (going away) or a first connection that never opens, for up to `recoveryWindowMs` from the first failure; then it rejects once with a terminal `CONNECT_FAILED` (a retry already open when the window ends goes on). A connection closed with any other code before the setup is answered rejects `connect()` at once, the same way. From the setup answer on, a loss is recovered as described here; a `connect()` still waiting for `ready` then settles with that recovery.
- Any other call that was waiting for its reply when the connection was lost, or when the application called `disconnect()`, fails at once (`Cannot call "<method>": not connected` when the SDK itself dropped the connection), even if the browser has not yet reported the connection closed; it is never sent again, because sending it twice could repeat its effect (a second outbound call).

**Real-browser check.** `scripts/browser/remote-stream-rewire.mjs` plays a call stream in an `<audio>` element in a real browser, moves it to a new peer connection through the SDK's stream facade the way a recovery does, and checks the element keeps playing the same `MediaStream`. It needs a browser, so it is not part of `npm test`:

```sh
npm install --no-save puppeteer-core@24
node scripts/browser/remote-stream-rewire.mjs chrome "/path/to/Google Chrome"
node scripts/browser/remote-stream-rewire.mjs firefox "/Applications/Firefox.app/Contents/MacOS/firefox"
```

Options, passed to `connect`:

| Option                      | Default | Meaning                                                                                            |
| --------------------------- | ------- | -------------------------------------------------------------------------------------------------- |
| `recoveryWindowMs`          | 60000   | How long after a loss a new recovery attempt may still start                                       |
| `recoveryAttemptIntervalMs` | 1000    | Pause between a failed attempt and the next one                                                    |
| `heartbeatTimeoutMs`        | 10000   | How long a peer connection may go without a gateway heartbeat before the connection counts as lost |

### Notes

- Pinning `rpc-websockets` library to version `7.10.0` so that the transpiling and compilation of the RPC Client works.
