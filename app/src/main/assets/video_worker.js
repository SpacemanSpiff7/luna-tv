// @ts-check
// Runs in a worker that video_path.js starts, right behind h264_frames.js.
// Sends Luna's encoded frames to NativeVideo.java, and stand-ins to WebView.

/**
 * What the worker tells the page. After 'off' WebView plays the stream, after
 * 'ended' there is none.
 * @typedef {{type: 'loaded' | 'on' | 'off' | 'ended'}
 *     | {type: 'received', frameCount: number}
 *     | DecoderStats} WorkerMessage
 */
/**
 * Sent by NativeVideo.java once a second, see DecoderStats.java.
 * @typedef {object} DecoderStats
 * @property {'stats'} type
 * @property {number} decodedFps
 * @property {number} shownFps
 * @property {number} decodeMs
 * @property {number} longestDecodeMs
 * @property {number} width
 * @property {number} height
 * @property {number | null} [sentFps]  added in this file, null if unknown
 */
/** @typedef {{type: 'ready' | 'failed'} | DecoderStats} NativeMessage */

const KEY_FRAME_REQUEST_INTERVAL_MS = 500;

/** @type {MessagePort} */
let nativePort;                    // to NativeVideo
/** @type {any} */
let activeTransformer = null;
let isNativeDecoderOpen = false;
let isSendingToNative = false;
let isReturningToWebView = false;  // at the next key frame
let isLeftToWebView = false;       // for the rest of this stream
let lastKeyFrameRequestAt = 0;
let receivedFrameCount = 0;

/** @type {WritableStreamDefaultWriter | null} */
let standInWriter = null;          // only where stand-ins can be skipped
let standInId = 0;
let lastStandInAt = 0;

let frameInspector = new FrameInspector();
let sentRateMeter = new SentRateMeter();
const frameOrderer = new FrameOrderer((frame) => {
  sentRateMeter.add(frame);
  nativePort.postMessage(frame.data, [frame.data]);
}, requestKeyFrame);

/** @param {WorkerMessage} message */
function tellPage(message) {
  self.postMessage(message);
}

// ── Stand-ins ──
// While the app shows the real video, WebView gets stand-ins, so WebRTC and
// Luna still see a running stream: a blank picture for each key frame, else
// a marker that holds no picture.
// (Never send empty data here: that crashes WebView.)
// WebRTC lets out one frame per tick of its clock. On a busy box the ticks
// come late, so with a marker for every frame they would pile up, and Luna
// would warn about the network. So most are skipped where possible. With
// none for 3 s, WebRTC would ask for a new key frame.
const MARKER = new Uint8Array([0, 0, 0, 1, 9, 0xF0]);
const BLANK_KEY_FRAME = new Uint8Array(909).fill(0x72);  // 0x72: a grey block
BLANK_KEY_FRAME.set([
  0, 0, 0, 1, 0x67, 0x42, 0xC0, 0x1F, 0xDA, 0x02, 0x80, 0xB6, 0x40,  // 640x352
  0, 0, 0, 1, 0x68, 0xCE, 0x3C, 0x80,
  0, 0, 0, 1, 0x65, 0x88, 0x84, 0xA2
]);
BLANK_KEY_FRAME[908] = 0x78;
const STAND_IN_INTERVAL_MS = 1000;
const FIRST_STAND_IN_ID = 1 << 20;            // above WebRTC's own frame ids

/**
 * Returns the frame to give to WebView instead, or null for none.
 * @param {any} frame
 */
function replaceWithStandIn(frame) {
  const isKeyFrame = frame.type === 'key';
  const now = performance.now();
  // Key frames always go back: their packet numbers tell WebRTC which lost
  // packets no longer matter.
  if (isKeyFrame || !standInWriter) {
    lastStandInAt = now;
    frame.data = (isKeyFrame ? BLANK_KEY_FRAME : MARKER).slice().buffer;
    return frame;
  }
  if (now - lastStandInAt < STAND_IN_INTERVAL_MS) return null;
  lastStandInAt = now;
  frame.data = MARKER.slice().buffer;
  // Without dependencies WebRTC doesn't wait for the skipped frames.
  const metadata = Object.assign(frame.getMetadata(), {
    frameId: FIRST_STAND_IN_ID + standInId++,
    dependencies: []
  });
  // @ts-ignore: TypeScript doesn't know Chrome's second argument
  standInWriter.write(new RTCEncodedVideoFrame(frame, {metadata: metadata}))
      .catch(() => {});                       // the stream has ended
  return null;
}

// ── Talking to the app ──
function requestKeyFrame() {
  const now = Date.now();
  if (!activeTransformer || !activeTransformer.sendKeyFrameRequest
      || now - lastKeyFrameRequestAt < KEY_FRAME_REQUEST_INTERVAL_MS) return;
  lastKeyFrameRequestAt = now;
  activeTransformer.sendKeyFrameRequest().catch(() => {});
}

function requestKeyFrameNow() {
  lastKeyFrameRequestAt = 0;
  requestKeyFrame();
}

/** @param {MessageEvent<string>} event */
function onNativeMessage(event) {
  /** @type {NativeMessage} */
  const message = JSON.parse(event.data);
  // The app drops all it gets before this, as the next one is a key frame.
  if (message.type === 'ready') nativePort.postMessage('fresh');
  if (isLeftToWebView) return;
  switch (message.type) {
    case 'ready':
      // A new decoder, at the start or after the app was in the background. Or
      // the app got too many late frames, and skips to a new key frame.
      isNativeDecoderOpen = true;
      isReturningToWebView = false;
      frameOrderer.reset({isWaitingForKeyFrame: true});
      requestKeyFrameNow();
      break;
    case 'failed':
      isNativeDecoderOpen = false;
      isReturningToWebView = isSendingToNative;
      requestKeyFrameNow();
      if (!isSendingToNative) tellPage({type: 'off'});
      break;
    case 'stats':
      tellPage(Object.assign(message, {sentFps: sentRateMeter.takeFps()}));
      break;
  }
}

self.onmessage = (event) => {
  nativePort = event.data;
  nativePort.onmessage = onNativeMessage;
  tellPage({type: 'loaded'});
};

// ── Luna's frames ──
// Only H.264 works here: NativeVideo opens an H.264 decoder, FrameInspector
// reads H.264 frame numbers, and the stand-ins are H.264 pictures. In December
// 2026 Luna's server sent H.264 even when asked for AV1 or H.265 (one game
// tried). Luna's page has a switch for AV1, so other formats go to WebView.
/** @param {any} frame */
function isH264(frame) {
  const mimeType = frame.getMetadata().mimeType;
  return !mimeType || mimeType.toLowerCase() === 'video/h264';
}

function countReceivedFrame() {
  receivedFrameCount++;
  if (receivedFrameCount % 10 === 0) {
    tellPage({type: 'received', frameCount: receivedFrameCount});
  }
}

function leaveToWebView() {
  isLeftToWebView = true;
  isNativeDecoderOpen = isSendingToNative = isReturningToWebView = false;
  frameOrderer.reset({isWaitingForKeyFrame: false});
  nativePort.postMessage('stop');
  tellPage({type: 'off'});
}

/**
 * Sends the frame to the app. Returns what WebView gets: a stand-in, nothing,
 * or the frame itself if WebView should play it.
 * @param {any} frame
 */
function handleFrame(frame) {
  const isKeyFrame = frame.type === 'key';
  if (isKeyFrame && !isLeftToWebView && !isH264(frame)) leaveToWebView();
  if (isLeftToWebView) return frame;
  if (!isKeyFrame && !isSendingToNative) {
    if (isNativeDecoderOpen) requestKeyFrame();
    return frame;
  }
  const data = frame.data;
  const timestamp = frame.timestamp !== undefined
      ? frame.timestamp : frame.getMetadata().rtpTimestamp;
  const frameInfo = frameInspector.inspect(new Uint8Array(data));
  if (isKeyFrame && isNativeDecoderOpen && !isSendingToNative) {
    isSendingToNative = true;
    tellPage({type: 'on'});
  }
  if (isKeyFrame && isReturningToWebView) {
    isSendingToNative = isReturningToWebView = false;
    tellPage({type: 'off'});
  }
  if (!isSendingToNative) return frame;
  const standIn = replaceWithStandIn(frame);
  countReceivedFrame();
  if (isReturningToWebView) {
    requestKeyFrame();
  } else {
    frameOrderer.add(Object.assign(frameInfo, {data, isKeyFrame, timestamp}));
  }
  return standIn;
}

/**
 * An error in here would end the stream, and WebView would get no video either.
 * So on any error, WebView plays the rest.
 * @param {any} frame
 */
function handleFrameSafely(frame) {
  try {
    return handleFrame(frame);
  } catch (error) {
    console.error('LunaTV: video path failed, WebView plays on', error);
    leaveToWebView();
    requestKeyFrameNow();
    return frame;
  }
}

/** @param {any} transformer */
function startStream(transformer) {
  activeTransformer = transformer;
  const standInStream = transformer.options && transformer.options.standInStream;
  standInWriter = standInStream ? standInStream.getWriter() : null;
  isNativeDecoderOpen = isSendingToNative = false;
  isReturningToWebView = isLeftToWebView = false;
  receivedFrameCount = 0;
  frameInspector = new FrameInspector();
  sentRateMeter = new SentRateMeter();
  frameOrderer.reset({isWaitingForKeyFrame: false});
  nativePort.postMessage('start');

  function onStreamEnded() {
    if (activeTransformer !== transformer) return;
    activeTransformer = null;
    isNativeDecoderOpen = isSendingToNative = false;
    nativePort.postMessage('stop');
    tellPage({type: 'ended'});
  }
  transformer.readable.pipeThrough(new TransformStream({
    transform(frame, controller) {
      const frameForWebView =
          activeTransformer === transformer ? handleFrameSafely(frame) : frame;
      if (frameForWebView) controller.enqueue(frameForWebView);
    }
  })).pipeTo(transformer.writable).then(onStreamEnded, onStreamEnded);
}

// @ts-ignore: only known in workers
self.onrtctransform = (event) => startStream(event.transformer);
