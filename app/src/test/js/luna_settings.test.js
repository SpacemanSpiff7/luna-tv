// Run with: node --test app/src/test/js/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(
    path.join(__dirname, '../../main/assets/luna_settings.js'), 'utf8');

/** Opens a page whose Luna has these modules: a source text and its exports. */
function openPage(settings, modules, extras = {}) {
  const page = {logs: [], timers: [], time: 0};
  const factories = modules.map(([sourceText, exports]) =>
      ({sourceText, exports}));
  const moduleLoader = Object.assign((id) => factories[id].exports, {m: factories});
  const window = {
    lunaTvSettings: settings,
    webpackChunkluna: Object.assign([], {push: (chunk) => chunk[2] && chunk[2](moduleLoader)}),
    addEventListener: (name, listener) => { page.load = listener; },
    ...extras.window
  };
  const context = vm.createContext({
    window, document: {readyState: 'complete', addEventListener() {}},
    localStorage: extras.localStorage || {getItem: () => null, setItem() {}},
    performance: {now: () => page.time},
    MutationObserver: class { observe() {} disconnect() {} },
    IDBTransaction: class {},
    setTimeout: (callback) => page.timers.push(callback),
    console: {
      log: (...parts) => page.logs.push(parts.join(' ')),
      warn: (...parts) => page.logs.push(parts.join(' '))
    }
  });
  // These modules are no real functions, so they carry their source text along.
  vm.runInContext(SOURCE.replace(
      'Function.prototype.toString.call(moduleFactory)', 'moduleFactory.sourceText'), context);
  if (page.load) page.load();
  return Object.assign(page, {window});
}

const SETTINGS = {maxH264Level: 51, webViewVersion: 159, videoWorkerSource: ''};

test('does nothing on pages without settings', () => {
  assert.deepStrictEqual(openPage(undefined, []).logs, []);
});

test('collects statistics as seldom as on a TV', () => {
  const store = {SAMPLE_INTERVAL_MS: 51, SLOW_POLLING_INTERVAL_MS: 1000};
  openPage(SETTINGS, [['SAMPLE_INTERVAL_MS=', {a: null, b: store}]]);
  assert.strictEqual(store.SAMPLE_INTERVAL_MS, 1000);
});

test('says so when Luna has changed', () => {
  const {logs} = openPage(SETTINGS, [['SAMPLE_INTERVAL_MS=', {a: null, b: {}}]]);
  assert.strictEqual(logs.length, 1);
  assert.match(logs[0], /TV statistics rate unavailable/);
});

test('refuses H.264 levels above the limit of the decoder', async () => {
  const support = {isH264ProfileLevelSupported: () => Promise.resolve(true)};
  openPage(SETTINGS, [['getSupportedCodecConfig(){', {a: undefined, b: support}]]);
  assert.strictEqual(await support.isH264ProfileLevelSupported('640034'), false);
  assert.strictEqual(await support.isH264ProfileLevelSupported('640033'), true);
});

test('leaves out the silent microphone', () => {
  class AudioInputState { supportsAudioInputOnBrowser() { return true; } }
  openPage(SETTINGS, [['supportsAudioInputOnBrowser(){', {a: AudioInputState}]]);
  assert.strictEqual(new AudioInputState().supportsAudioInputOnBrowser(), false);
});

test('closes the metric store even if its records can not be saved', async () => {
  let isClosed = false;
  class MetricStore {
    store() {}
    getDatabase() { return Promise.reject(new Error('no database')); }
    close() { isClosed = true; }
  }
  const {logs} = openPage(SETTINGS, [['class AbstractMetricStore{', {a: MetricStore}]]);
  const store = new MetricStore();
  store.store({value: 1});
  await store.close();
  assert.ok(isClosed);
  assert.match(logs.at(-1), /metrics not saved/);
});
