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

  // Each needs one Luna module, found by a piece of its source text.
  let pendingAdjustments = /** @type {Adjustment[]} */ ([
    settings.maxH264Level && {
      description: 'H.264 level limit',
      sourceText: 'getSupportedCodecConfig(){',
      apply: (/** @type {LunaModule} */ codecModule) =>
          limitH264Level(codecModule, settings.maxH264Level)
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
