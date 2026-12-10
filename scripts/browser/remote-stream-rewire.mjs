// Real-browser check of the remote stream facade (src/v1/remoteStreams.ts): an <audio> element plays a
// call stream, the stream's media moves to a new peer connection the way a recovery moves it, and the
// element must keep playing the same MediaStream object with no help from the application.
//
// Not part of `npm test`: it needs a real browser. Run it by hand (see README, "Session recovery"):
//
//   npm install --no-save puppeteer-core@24
//   node scripts/browser/remote-stream-rewire.mjs chrome "/path/to/Google Chrome"
//   node scripts/browser/remote-stream-rewire.mjs firefox "/Applications/Firefox.app/Contents/MacOS/firefox"
//
// Exits non-zero if any case fails. Each case prints one JSON line.
import { createRequire } from "module";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";

const require = createRequire(import.meta.url);
const puppeteer = require("puppeteer-core");
const ts = require("typescript");

const [browserName, executablePath] = process.argv.slice(2);
if (!browserName || !executablePath) {
  console.error("usage: node scripts/browser/remote-stream-rewire.mjs <chrome|firefox> <browser executable>");
  process.exit(2);
}

// The SDK's own facade, transpiled to an ES module the page can load
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const facadeSource = readFileSync(path.join(repoRoot, "src/v1/remoteStreams.ts"), "utf8");
const facadeModule = ts.transpileModule(facadeSource, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ES2020 } }).outputText;

// Runs in the page. sameTrackId: the new peer's offer repeats the old msid track id. Chrome takes the
// remote track id from the msid, so its new track then has the old one's id; Firefox generates its own.
const pageCase = async (sameTrackId) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const ctx = new AudioContext();
  const osc = ctx.createOscillator();
  const dest = ctx.createMediaStreamDestination();
  osc.connect(dest);
  osc.start();
  const source = dest.stream.getAudioTracks()[0];

  // One loopback pair: a sends audio, b receives it as a remote track in a remote stream. The offer's
  // msid is rewritten the way the gateway writes it: the call's stream id, and a track id of its own.
  async function pair(sendTrack, msidTrackId) {
    const a = new RTCPeerConnection();
    const b = new RTCPeerConnection();
    a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate);
    b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate);
    const sendStream = new MediaStream([sendTrack]);
    a.addTrack(sendTrack, sendStream);
    const gotTrack = new Promise((r) => (b.ontrack = (e) => r(e)));
    await a.setLocalDescription();
    const sdp = a.localDescription.sdp.split(sendStream.id).join("call-1").split(sendTrack.id).join(msidTrackId);
    await b.setRemoteDescription({ type: "offer", sdp });
    await b.setLocalDescription();
    await a.setRemoteDescription(b.localDescription);
    return { a, b, ev: await gotTrack };
  }

  const facade = new window.RemoteStreams();
  const first = await pair(source, "track-1");
  const { appStream, isNew } = facade.present(first.ev.streams[0], first.ev.track, first.ev.transceiver.mid);
  const el = document.createElement("audio");
  el.srcObject = appStream;
  document.body.appendChild(el);
  await el.play();
  const events = [];
  el.onended = () => events.push("element ended");
  el.onpause = () => events.push("element pause");
  await sleep(1000);

  // The recovery: a new peer delivers the same call stream; the facade rewires it, then the old peer closes
  const second = await pair(source.clone(), sameTrackId ? "track-1" : "track-2");
  const rewired = facade.present(second.ev.streams[0], second.ev.track, second.ev.transceiver.mid);
  first.b.close();
  first.a.close();
  await sleep(300);
  // Read before captureStream(): after it, Chrome's srcObject getter no longer returns the same object
  const sameObject = rewired.appStream === appStream && el.srcObject === appStream;

  const cap = el.captureStream ? el.captureStream() : el.mozCaptureStream();
  const rendersAudio = cap.getAudioTracks().length > 0;
  const analyser = ctx.createAnalyser();
  if (rendersAudio) {
    ctx.createMediaStreamSource(cap).connect(analyser);
  }
  const t0 = el.currentTime;
  await sleep(1500);
  const buf = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(buf);
  const level = rendersAudio ? Math.sqrt(buf.reduce((s, v) => s + v * v, 0) / buf.length) : 0;
  const result = {
    sameTrackId,
    trackIdsEqual: first.ev.track.id === second.ev.track.id,
    firstWasNew: isNew,
    sameObject,
    tracks: appStream.getTracks().map((t) => (t === second.ev.track ? "new" : "old") + ":" + t.readyState),
    elementEnded: el.ended,
    elementPaused: el.paused,
    currentTimeAdvanced: +(el.currentTime - t0).toFixed(2),
    renderedLevel: +level.toFixed(3),
    events,
  };
  second.a.close();
  second.b.close();
  return result;
};

const browser = await puppeteer.launch({
  executablePath,
  headless: true,
  browser: browserName,
  args: browserName === "chrome" ? ["--autoplay-policy=no-user-gesture-required"] : [],
  extraPrefsFirefox: { "media.autoplay.default": 0, "media.autoplay.blocking_policy": 0 },
});
let failed = false;
try {
  const version = await browser.version();
  for (const sameTrackId of [false, true]) {
    const page = await browser.newPage();
    await page.goto("about:blank");
    await page.addScriptTag({ type: "module", content: `${facadeModule}\nwindow.RemoteStreams = RemoteStreams;` });
    await page.waitForFunction(() => Boolean(window.RemoteStreams));
    const result = await page.evaluate(pageCase, sameTrackId);
    // Playing means: same object, one live new track, the element neither ended nor paused, and time moving.
    // Firefox's captured level reads 0 in headless runs, so the level is reported but only Chrome's is judged.
    const playing =
      result.sameObject &&
      result.tracks.length === 1 &&
      result.tracks[0] === "new:live" &&
      !result.elementEnded &&
      !result.elementPaused &&
      result.currentTimeAdvanced > 1 &&
      (browserName !== "chrome" || result.renderedLevel > 0.1);
    failed = failed || !playing;
    console.log(JSON.stringify({ browser: version, pass: playing, ...result }));
    await page.close();
  }
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
