// @ts-check
// Takes Luna's encoded H.264 frames and hands them to the app's own player
// (NativeVideo.java). Falls back to WebView's player. The frames are handled in
// a worker, see video_worker.js.
//
// MainActivity sets window.lunaTvSettings before this script runs, on Luna's
// pages only.
(function () {
  const settings = window.lunaTvSettings;
  const nativeBridge = window.lunaTvVideo;        // added by NativeVideo.java
  if (!settings || !settings.videoWorkerSource
      || !nativeBridge
      || window.lunaTvVideoState
      || !window.RTCPeerConnection
      || !window.RTCRtpScriptTransform) return;

  const {videoWorkerSource, webViewVersion} = settings;
  /** @type {Worker} */
  let worker;
  try {
    worker = new Worker(URL.createObjectURL(
        new Blob([videoWorkerSource], {type: 'text/javascript'})));
  } catch (error) {
    console.error('LunaTV: video path unavailable', error);
    return;
  }

  /** @type {NonNullable<Window['lunaTvVideoState']>} */
  const videoState = window.lunaTvVideoState = {isNative: false, decoderStats: null};
  let isWorkerLoaded = false;
  let isNativeStarting = false;

  const channel = new MessageChannel();
  nativeBridge.postMessage('video', [channel.port1]);
  worker.postMessage(channel.port2, [channel.port2]);

  // ── Page: let the app's video show through ──
  // While the app shows the video, hide WebView's copy (a hidden video costs no
  // drawing) and make everything behind Luna's buttons see-through.
  const SEE_THROUGH_ATTRIBUTE = 'data-lunatv-see-through';
  const STYLE_ID = 'lunatv-see-through-style';
  let markTimer = 0;

  function markVideoAncestors() {
    document.querySelectorAll('video').forEach((video) => {
      /** @type {HTMLElement | null} */
      let element = video;
      for (; element; element = element.parentElement) {
        if (!element.hasAttribute(SEE_THROUGH_ATTRIBUTE)) {
          element.setAttribute(SEE_THROUGH_ATTRIBUTE, '');
        }
      }
    });
  }

  function addSeeThroughStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `[${SEE_THROUGH_ATTRIBUTE}]{background:transparent!important}`
        + `video[${SEE_THROUGH_ATTRIBUTE}]{visibility:hidden!important}`;
    document.head.appendChild(style);
  }

  /** @param {boolean} isVisible */
  function setNativeVideoVisible(isVisible) {
    videoState.isNative = isVisible;
    clearInterval(markTimer);
    if (isVisible) {
      addSeeThroughStyle();
      markVideoAncestors();
      markTimer = setInterval(markVideoAncestors, 1000);
    } else {
      document.querySelectorAll(`[${SEE_THROUGH_ATTRIBUTE}]`).forEach((element) =>
          element.removeAttribute(SEE_THROUGH_ATTRIBUTE));
    }
    console.log('LunaTV: native video ' + (isVisible ? 'on' : 'off'));
  }

  // ── Statistics ──
  // Luna warns about "decoding problems" from the decode time in getStats().
  // WebView no longer decodes the real video, so report the time and size of
  // the one on screen, and count the frames that the worker received.
  // Until the first real figure arrives, no decode time is added.
  /** @type {number[]} */
  let recentDecodeTimesMs = [];
  let typicalDecodeMs = 0;
  let receivedFrameCount = 0;
  let totalDecodeSeconds = 0;

  /** @param {DecoderStats} decoderStats */
  function onDecoderStats(decoderStats) {
    videoState.decoderStats = decoderStats;
    // The middle of the last five: one slow second is no problem, three are.
    recentDecodeTimesMs = recentDecodeTimesMs.concat(decoderStats.decodeMs).slice(-5);
    const sortedTimes = recentDecodeTimesMs.slice().sort((a, b) => a - b);
    typicalDecodeMs = sortedTimes[(sortedTimes.length - 1) >> 1];
    if (window.lunaTvOnDecoderStats) window.lunaTvOnDecoderStats(decoderStats);
  }

  /** @param {number} frameCount  since the stream started */
  function onFramesReceived(frameCount) {
    const newFrames = frameCount - receivedFrameCount;
    receivedFrameCount = frameCount;
    totalDecodeSeconds += newFrames * typicalDecodeMs / 1000;
  }

  /** @param {RTCInboundRtpStreamStats} webViewStats */
  function describeNativeVideo(webViewStats) {
    const decoderStats = videoState.decoderStats;
    return Object.assign({}, webViewStats, {
      framesReceived: receivedFrameCount,
      framesDecoded: receivedFrameCount,
      framesDropped: 0,
      totalDecodeTime: totalDecodeSeconds,
      frameWidth: decoderStats ? decoderStats.width : webViewStats.frameWidth,
      frameHeight: decoderStats ? decoderStats.height : webViewStats.frameHeight
    });
  }

  /** @param {RTCStatsReport} report */
  function correctReport(report) {
    if (!videoState.isNative && !isNativeStarting) return report;
    const correctedReport = new Map();
    report.forEach((stats, id) => {
      const isReceivedVideo = stats.type === 'inbound-rtp' && stats.kind === 'video';
      correctedReport.set(id, isReceivedVideo ? describeNativeVideo(stats) : stats);
    });
    return correctedReport;
  }

  worker.onmessage = (event) => {
    /** @type {WorkerMessage} */
    const message = event.data;
    switch (message.type) {
      case 'loaded':
        isWorkerLoaded = true;
        break;
      case 'on':
      case 'off':
      case 'ended':
        isNativeStarting = false;
        setNativeVideoVisible(message.type === 'on');
        if (message.type === 'off' && window.lunaTvOnWebViewPlays) window.lunaTvOnWebViewPlays();
        break;
      case 'received':
        onFramesReceived(message.frameCount);
        break;
      case 'stats':
        onDecoderStats(message);
        break;
    }
  };

  // ── Hook ──
  // A script transform only takes back the frames it was given. Stand-ins that
  // depend on nothing are new frames, so they go in through Chrome's older API.
  // Versions before 159 would take their ids for packet numbers and then drop
  // packets that are still needed.
  /** @param {RTCRtpReceiver} receiver */
  function openStandInStream(receiver) {
    if (!(webViewVersion >= 159) || !receiver.createEncodedStreams) return null;
    try {
      return receiver.createEncodedStreams().writable;
    } catch (error) {
      console.warn('LunaTV: every frame needs a stand-in', error);
      return null;
    }
  }

  /** @param {RTCRtpReceiver} receiver */
  function attachVideoPath(receiver) {
    // Without its worker (say, blocked by a new page policy) a transform would
    // swallow the video, so leave the stream alone then.
    if (receiver.track.kind !== 'video' || receiver.transform || !isWorkerLoaded) return;
    try {
      const standInStream = openStandInStream(receiver);
      // Comes second, so that the frames go to the script transform.
      receiver.transform = new RTCRtpScriptTransform(
          worker, {standInStream}, standInStream ? [standInStream] : []);
      isNativeStarting = true;
      receivedFrameCount = totalDecodeSeconds = 0;
    } catch (error) {
      console.error('LunaTV: video path failed', error);
    }
  }

  // Luna keeps its connection private, and a transform has to be attached before
  // the first frame. So this one browser class is extended, not replaced: it
  // behaves the same, and only connections made by this page are affected.
  // The older API is only open right after a receiver was made, which happens
  // in addTransceiver or createOffer. The track event is a safety net.
  // @ts-ignore: all arguments are passed on as they are
  window.RTCPeerConnection = class extends window.RTCPeerConnection {
    /** @param {ConstructorParameters<typeof RTCPeerConnection>} connectionArguments */
    constructor(...connectionArguments) {
      super(...connectionArguments);
      this.addEventListener('track', (event) => attachVideoPath(event.receiver));
    }

    /** @param {Parameters<RTCPeerConnection['addTransceiver']>} transceiverArguments */
    addTransceiver(...transceiverArguments) {
      const transceiver = super.addTransceiver(...transceiverArguments);
      attachVideoPath(transceiver.receiver);
      return transceiver;
    }

    // @ts-ignore
    createOffer(...offerArguments) {
      const offerPromise = super.createOffer(...offerArguments);
      this.getReceivers().forEach(attachVideoPath);
      return offerPromise;
    }

    /** @param {Parameters<RTCPeerConnection['getStats']>} statsArguments */
    getStats(...statsArguments) {
      const reportPromise = super.getStats(...statsArguments);
      return reportPromise && reportPromise.then
          ? reportPromise.then(correctReport) : reportPromise;
    }
  };
})();
