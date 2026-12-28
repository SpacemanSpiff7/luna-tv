// @ts-check
// Adjusts Luna's web player for TV boxes through Luna's own settings objects.
//
// Luna is built with webpack, whose public chunk list hands out the module
// loader. That gives access to the same stores Luna's code reads, so nothing
// built into the browser has to be replaced. If a Luna update moves one of
// them, that adjustment is skipped and Luna keeps its default.
//
// MainActivity sets window.lunaTvSettings before this script runs, on Luna's
// pages only.
(function () {
  const settings = window.lunaTvSettings;
  if (!settings || window.lunaTvSettingsStarted) return;
  window.lunaTvSettingsStarted = true;

  const WARN_AFTER_MS = 60000;

  // Finds what a Luna module exports by what it looks like: names are shortened.
  /**
   * @param {LunaModule} lunaModule
   * @param {(exported: any) => unknown} isWanted
   */
  function findExports(lunaModule, isWanted) {
    const found = Object.values(lunaModule).filter((exported) => exported && isWanted(exported));
    if (!found.length) throw new Error('Luna has changed: export not found');
    return found;
  }

  /**
   * @param {LunaModule} lunaModule
   * @param {string[]} methodNames
   */
  function findClassWith(lunaModule, ...methodNames) {
    return findExports(lunaModule, ({prototype}) =>
        prototype && methodNames.every((name) => prototype[name]))[0];
  }

  // Luna's 1080p modes allow 24-30 Mbps. Some TV boxes can't take in that many
  // packets and still show every frame, which stutters. The automatic limit goes
  // one step down after five such seconds within two minutes, and is remembered
  // for a week. Without the native player nothing measures this, so then it is
  // the middle step.
  const AUTOMATIC_LIMITS = [20000000, 15000000, 10000000];
  const MIN_SHOWN_SHARE = 0.85;                   // of the expected frames
  const SLOW_WINDOW_MS = 120000;
  const MAX_SLOW_SECONDS = 5;
  const SETTLE_MS = 8000;                         // after the start and each step
  const MEMORY_KEY = 'lunaTvBitrateLimit';
  const MEMORY_MS = 7 * 24 * 3600 * 1000;

  // Set by video_path.js, which runs first. The setting can be on in a WebView
  // that can't hand over its video.
  const isNativePlayerUsed = Boolean(window.lunaTvVideoState);
  const frameRate = isNativePlayerUsed ? settings.frameRate : settings.frameRateInWebView;
  const isLimitAutomatic = settings.isBitrateLimitAutomatic && isNativePlayerUsed;
  let bitrateLimit = settings.maxBitrate;         // 0 is none
  if (isLimitAutomatic) {
    bitrateLimit = readRememberedLimit();
  } else if (settings.isBitrateLimitAutomatic) {
    bitrateLimit = AUTOMATIC_LIMITS[1];
  }
  /** @type {any} */
  let serverChannel = null;
  let lastStatsAt = -Infinity;
  /** @type {number[]} */
  let slowTimes = [];
  let settledAt = 0;

  function readRememberedLimit() {
    try {
      const memory = JSON.parse(localStorage.getItem(MEMORY_KEY) || 'null');
      const isUsable = memory && Date.now() - memory.savedAt < MEMORY_MS
          && AUTOMATIC_LIMITS.includes(memory.limit);
      return isUsable ? memory.limit : 0;
    } catch (error) {
      return 0;
    }
  }

  /** @param {number} limit */
  function rememberLimit(limit) {
    try {
      localStorage.setItem(MEMORY_KEY, JSON.stringify({limit, savedAt: Date.now()}));
    } catch (error) {
      console.warn('LunaTV: bitrate limit not remembered', error);
    }
  }

  /** @param {LunaModule} lunaStores */
  function limitBitrate(lunaStores) {
    const {debugState, clientSettingsState, featureState} = lunaStores.rootStore;
    // Luna's "limited data" mode is lower still, so leave that choice alone.
    Object.defineProperty(debugState, 'bitrateOverride', {
      configurable: true,
      get: () => bitrateLimit
          && clientSettingsState.videoQualityOption !== lunaStores.VideoQuality.LIMITED
          ? {
            minBitrate: 6000000,
            startBitrate: bitrateLimit,
            maxBitrate: bitrateLimit,
            videoQuality: 'STANDARD'
          } : null,
      set: () => {}
    });
    // At a lower bitrate Luna's server would otherwise drop the picture to 720p.
    const lunaFeatures = Object.getPrototypeOf(featureState);
    Object.defineProperty(featureState, 'shouldDisableDynamicDownsampling', {
      configurable: true,
      get: () => Boolean(bitrateLimit)
          || Reflect.get(lunaFeatures, 'shouldDisableDynamicDownsampling', featureState)
    });
  }

  // Luna's channel to its server can send changed limits in the middle of a game.
  /** @param {LunaModule} channelModule */
  function rememberServerChannel(channelModule) {
    const channelClass = findClassWith(channelModule, 'sendDebugDisplayConfigUpdate');
    const onOpen = channelClass.prototype.onOpen;
    channelClass.prototype.onOpen = function () {
      serverChannel = this;
      return onOpen.call(this);
    };
  }

  // Called by video_path.js once a second with the native player's figures.
  /** @param {DecoderStats} decoderStats */
  function watchForSlowPicture(decoderStats) {
    const now = performance.now();
    const isNewStream = now - lastStatsAt > SETTLE_MS;
    lastStatsAt = now;
    if (isNewStream) settledAt = now + SETTLE_MS;
    const nextLimit = AUTOMATIC_LIMITS.find((limit) => !bitrateLimit || limit < bitrateLimit);
    // Luna may send fewer frames than requested. That is no reason to go down.
    const expectedFps = Math.min(frameRate, decoderStats.sentFps || frameRate);
    if (!nextLimit || now < settledAt
        || decoderStats.shownFps >= expectedFps * MIN_SHOWN_SHARE) return;
    slowTimes = slowTimes.filter((time) => now - time < SLOW_WINDOW_MS);
    slowTimes.push(now);
    if (slowTimes.length < MAX_SLOW_SECONDS) return;
    slowTimes = [];
    settledAt = now + SETTLE_MS;
    rememberLimit(nextLimit);
    changeLimit(nextLimit, 'the picture was slow');
  }

  // Called by video_path.js when WebView's player takes over a stream. This is
  // not remembered: the native player plays again after the next page load.
  function limitForWebView() {
    const middleLimit = AUTOMATIC_LIMITS[1];
    if (bitrateLimit && bitrateLimit <= middleLimit) return;
    changeLimit(middleLimit, 'WebView plays the video');
  }

  /**
   * @param {number} limit
   * @param {string} reason
   */
  function changeLimit(limit, reason) {
    bitrateLimit = limit;
    console.log('LunaTV: ' + reason + ', bitrate limit is now ' + limit);
    if (serverChannel) serverChannel.sendDebugDisplayConfigUpdate().catch(() => {});
  }
  if (isLimitAutomatic) {
    window.lunaTvOnDecoderStats = watchForSlowPicture;
    window.lunaTvOnWebViewPlays = limitForWebView;
  }

  // Luna collects full WebRTC statistics every 51 ms on desktop browsers, but
  // every 1000 ms on the smart TVs it knows. Each collection is expensive.
  /** @param {LunaModule} metricsModule */
  function useTvStatisticsRate(metricsModule) {
    findExports(metricsModule, (exported) =>
        exported.SAMPLE_INTERVAL_MS && exported.SLOW_POLLING_INTERVAL_MS
    ).forEach((metricsStore) => {
      metricsStore.SAMPLE_INTERVAL_MS = Math.max(
          metricsStore.SAMPLE_INTERVAL_MS, metricsStore.SLOW_POLLING_INTERVAL_MS);
    });
  }

  // Luna asks the browser for the highest H.264 level it can play, starting at
  // 5.2. WebView says yes to all, but some TV decoders (e.g. Amlogic S905Y4)
  // refuse video labelled above 5.1. So answer with the real decoder's limit,
  // and Luna's server labels the video to match. 1080p60 needs only 4.2.
  /**
   * @param {LunaModule} codecModule
   * @param {number} maxLevel  times 10
   */
  function limitH264Level(codecModule, maxLevel) {
    const codecSupport = findExports(codecModule,
        (exported) => exported.isH264ProfileLevelSupported)[0];
    const isSupportedByWebView = codecSupport.isH264ProfileLevelSupported;
    /** @param {string} profileLevelId  6 hex digits, the last 2 are the level */
    codecSupport.isH264ProfileLevelSupported = function (profileLevelId) {
      const level = parseInt(profileLevelId.slice(-2), 16);
      return level > maxLevel
          ? Promise.resolve(false) : isSupportedByWebView.call(this, profileLevelId);
    };
  }

  // On browsers, Luna sends a silent sound track all game long, ready for a
  // microphone. The app has no microphone permission, so do what Luna does on
  // most smart TVs: leave it out. That saves encoding, encrypting and sending 50
  // packets a second, and a second sound output.
  /** @param {LunaModule} audioInputModule */
  function skipSilentMicrophone(audioInputModule) {
    const AudioInputState = findClassWith(audioInputModule, 'supportsAudioInputOnBrowser');
    AudioInputState.prototype.supportsAudioInputOnBrowser = () => false;
  }

  // Luna saves about eight measurements a second, each in a database commit of
  // its own. Save them together instead: every record is kept, a little later.
  /** @param {LunaModule} storeModule */
  function groupMetricWrites(storeModule) {
    const WRITE_INTERVAL_MS = 10000;
    const MetricStore = findClassWith(storeModule, 'store', 'getDatabase');
    const closeStore = MetricStore.prototype.close;
    /** @type {Map<any, object[]>} */
    const waitingRecords = new Map();             // metric store -> its records

    /** @param {any} metricStore */
    async function writeRecords(metricStore) {
      const records = waitingRecords.get(metricStore);
      waitingRecords.delete(metricStore);
      const database = records && await metricStore.getDatabase();
      if (!database) return;
      metricStore.quotaThrottle.execute(metricStore.checkStorageLimit);
      const transaction = metricStore.databaseUtils.getReadWriteTransaction(
          ['store'], database, metricStore.objectStoreName);
      if (!(transaction instanceof IDBTransaction)) {
        metricStore.handleTransactionError(transaction);
        return;
      }
      const objectStore = transaction.objectStore(metricStore.objectStoreName);
      // One after the other, so that input never waits for the whole group.
      const addNextRecord = () => {
        if (!records.length) return;
        const request = objectStore.add(records.shift());
        request.onsuccess = addNextRecord;
        request.onerror = (/** @type {Event} */ event) => {
          event.preventDefault();                 // keeps the others
          if (request.error?.name === 'QuotaExceededError') {
            metricStore.handleQuotaExceededError();
          } else {
            addNextRecord();
          }
        };
      };
      addNextRecord();
    }

    // Metrics are not worth an error in Luna: records that can't be saved are lost.
    const tryWriteRecords = (/** @type {any} */ metricStore) =>
        writeRecords(metricStore).catch((error) =>
            console.warn('LunaTV: metrics not saved', error));
    const writeAll = () => Array.from(waitingRecords.keys()).forEach(tryWriteRecords);

    MetricStore.prototype.store = function (/** @type {object} */ record) {
      if (!waitingRecords.size) setTimeout(writeAll, WRITE_INTERVAL_MS);
      if (!waitingRecords.has(this)) waitingRecords.set(this, []);
      if (!MetricStore.stopAllCollection) waitingRecords.get(this)?.push(record);
      return Promise.resolve();
    };
    MetricStore.prototype.close = async function () {
      await tryWriteRecords(this);
      return closeStore.call(this);
    };
    document.addEventListener('visibilitychange', writeAll);
  }

  // Luna tells its server the screen's refresh rate, always 60, and the server
  // sends that many frames. It accepts 30, 50 and 60. NativeVideo is told the
  // same rate, so it can space the frames evenly.
  /** @param {LunaModule} displayModule */
  function requestFrameRate(displayModule) {
    findExports(displayModule, (exported) => exported.fps)[0].fps = frameRate;
    if (window.lunaTvVideo) window.lunaTvVideo.postMessage('frameRate:' + frameRate);
  }

  // Each needs one Luna module, found by a piece of its source text.
  let pendingAdjustments = /** @type {Adjustment[]} */ ([
    (settings.maxBitrate || settings.isBitrateLimitAutomatic) && {
      description: 'bitrate limit',
      sourceText: 'rootStore:()=>',
      apply: limitBitrate
    },
    isLimitAutomatic && {
      description: 'bitrate change in a game',
      sourceText: 'sendDebugDisplayConfigUpdate(){',
      apply: rememberServerChannel
    },
    settings.maxH264Level && {
      description: 'H.264 level limit',
      sourceText: 'getSupportedCodecConfig(){',
      apply: (/** @type {LunaModule} */ codecModule) =>
          limitH264Level(codecModule, settings.maxH264Level)
    },
    {
      description: frameRate + ' fps request',
      sourceText: 'avcCodecLevel:',
      apply: requestFrameRate
    },
    {
      description: 'TV statistics rate',
      sourceText: 'SAMPLE_INTERVAL_MS=',
      apply: useTvStatisticsRate
    },
    {
      description: 'no silent microphone',
      sourceText: 'supportsAudioInputOnBrowser(){',
      apply: skipSilentMicrophone
    },
    {
      description: 'grouped metric writes',
      sourceText: 'class AbstractMetricStore{',
      apply: groupMetricWrites
    }
  ].filter(Boolean));

  /**
   * @param {Adjustment} adjustment
   * @param {LunaModule} lunaModule
   */
  function applyAdjustment(adjustment, lunaModule) {
    pendingAdjustments = pendingAdjustments.filter((pending) => pending !== adjustment);
    try {
      adjustment.apply(lunaModule);
      console.log('LunaTV: ' + adjustment.description + ' on');
    } catch (error) {
      console.warn('LunaTV: ' + adjustment.description + ' unavailable', error);
    }
  }

  // Module ids change with every Luna build, so look for known source text.
  /** @param {ModuleFactory} moduleFactory */
  function findAdjustments(moduleFactory) {
    const moduleSource = Function.prototype.toString.call(moduleFactory);
    return pendingAdjustments.filter(({sourceText}) => moduleSource.includes(sourceText));
  }

  /** @returns {WebpackChunk[] | null} */
  function getChunkList() {
    const name = Object.keys(window).find((key) => key.startsWith('webpackChunk'));
    const chunkList = name && /** @type {any} */ (window)[name];
    // webpack puts its own push on the list when it starts.
    return chunkList && chunkList.push !== Array.prototype.push ? chunkList : null;
  }

  // Luna loads its streaming modules only once a game is opened, in several
  // chunks that need each other. Running one of them too early breaks Luna, so
  // let Luna run it and adjust it right after.
  /** @param {WebpackChunk[]} chunkList */
  function adjustLaterModules(chunkList) {
    const addChunk = chunkList.push;
    chunkList.push = (chunk) => {
      const moduleFactories = chunk[1];
      if (pendingAdjustments.length) {
        Object.keys(moduleFactories).forEach((moduleId) => {
          const runModule = moduleFactories[moduleId];
          const adjustments = findAdjustments(runModule);
          if (!adjustments.length) return;
          moduleFactories[moduleId] = function (module, exports, moduleLoader) {
            runModule.call(this, module, exports, moduleLoader);
            adjustments.forEach((adjustment) => applyAdjustment(adjustment, module.exports));
          };
        });
      }
      return addChunk(chunk);
    };
  }

  // The modules Luna starts with have all run by the time the page is complete.
  /**
   * @param {ModuleLoader['m']} moduleFactories
   * @param {ModuleLoader} moduleLoader
   */
  function adjustFirstModules(moduleFactories, moduleLoader) {
    Object.keys(moduleFactories).forEach((moduleId) =>
        findAdjustments(moduleFactories[moduleId]).forEach((adjustment) =>
            applyAdjustment(adjustment, moduleLoader(moduleId))));
  }

  let hasStarted = false;
  function start() {
    const chunkList = !hasStarted && getChunkList();
    if (!chunkList) return;
    hasStarted = true;
    headObserver.disconnect();
    chunkList.push([['luna-tv'], {}, (moduleLoader) => {
      const firstModules = Object.assign({}, moduleLoader.m);
      const adjust = () => adjustFirstModules(firstModules, moduleLoader);
      if (document.readyState === 'complete') adjust();
      else window.addEventListener('load', adjust);
    }]);
    adjustLaterModules(chunkList);
  }
  // Luna asks for a later chunk by adding a script to the head, so this always
  // gets in before that chunk arrives.
  const headObserver = new MutationObserver((mutations) => {
    if (mutations.some((mutation) => mutation.target === document.head)) start();
  });
  headObserver.observe(document, {childList: true, subtree: true});
  window.addEventListener('load', start);

  setTimeout(() => pendingAdjustments.forEach((adjustment) =>
      console.warn('LunaTV: ' + adjustment.description + ' not found in Luna so far')),
      WARN_AFTER_MS);
})();
