// Run with: node --test app/src/test/js/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ASSETS = path.join(__dirname, '../../main/assets');
const WORKER_SOURCE = ['h264_frames.js', 'video_worker.js']
    .map((name) => fs.readFileSync(path.join(ASSETS, name), 'utf8')).join('');

// ── A small H.264 writer ──
function expGolomb(value) {
  const bits = (value + 1).toString(2);
  return '0'.repeat(bits.length - 1) + bits;
}

function toBytes(bits) {
  const padded = bits + '1' + '0'.repeat((8 - (bits.length + 1) % 8) % 8);
  return padded.match(/.{8}/g).map((byte) => parseInt(byte, 2));
}

function createFrame(number, {isKeyFrame = false, isReference = true, numberBits = 8} = {}) {
  const sps = [0, 0, 0, 1, 0x67, 66, 0xC0, 31,
    ...toBytes(expGolomb(0) + expGolomb(numberBits - 4) + expGolomb(0))];
  const frameNumber = (number % (1 << numberBits)).toString(2).padStart(numberBits, '0');
  const slice = [0, 0, 0, 1, isKeyFrame ? 0x65 : isReference ? 0x61 : 0x01,
    ...toBytes(expGolomb(0) + expGolomb(5) + expGolomb(0) + frameNumber),
    0xAA, 0xAA, 0xAA, 0xAA];
  return {
    number,
    type: isKeyFrame ? 'key' : 'delta',
    timestamp: number * 1500,                 // 60 fps
    data: new Uint8Array([...(isKeyFrame ? sps : []), ...slice]).buffer,
    getMetadata: () => ({mimeType: 'video/H264'})
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

function startWorker({standInFrameClass} = {}) {
  const result = {toApp: [], commands: [], toPage: [], toWebView: [], keyFrameRequests: 0};
  const numberOfData = new Map();
  let time = 100000;
  const appPort = {
    postMessage(message) {
      if (typeof message === 'string') result.commands.push(message);
      else result.toApp.push(numberOfData.get(message));
    }
  };
  const self = {postMessage: (message) => result.toPage.push(message)};
  vm.runInNewContext(WORKER_SOURCE, {
    self, TransformStream, Uint8Array, console: {error() {}},
    performance: {now: () => time}, Date: {now: () => time},
    RTCEncodedVideoFrame: standInFrameClass
  });
  self.onmessage({data: appPort});
  let input;
  self.onrtctransform({transformer: {
    readable: new ReadableStream({start(controller) { input = controller; }}),
    writable: new WritableStream({write(frame) { result.toWebView.push(frame); }}),
    options: standInFrameClass ? {standInStream: new WritableStream()} : {},
    sendKeyFrameRequest() { result.keyFrameRequests++; return Promise.resolve(); }
  }});
  return Object.assign(result, {
    say: (message) => appPort.onmessage({data: JSON.stringify(message)}),
    async send(...frames) {
      for (const frame of frames) {
        time += 17;
        numberOfData.set(frame.data, frame.number);
        input.enqueue(frame);
        await settle();
      }
    },
    end: () => input.close(),
    pageMessageTypes: () => result.toPage.map((message) => message.type)
  });
}

const range = (from, to) => Array.from({length: to - from}, (_, i) => from + i);

test('sends every frame to the app, and a stand-in for each to WebView', async () => {
  const worker = startWorker();
  worker.say({type: 'ready'});
  await worker.send(createFrame(0, {isKeyFrame: true}), ...range(1, 40).map((n) => createFrame(n)));
  assert.deepStrictEqual(worker.toApp, range(0, 40));
  assert.strictEqual(worker.toWebView.length, 40);
  assert.strictEqual(worker.toWebView[0].data.byteLength, 909);
  assert.strictEqual(worker.toWebView[1].data.byteLength, 6);
  assert.deepStrictEqual(worker.pageMessageTypes().slice(0, 2), ['loaded', 'on']);
});

test('answers before it goes on with a key frame when the app starts afresh', async () => {
  const worker = startWorker();
  worker.say({type: 'ready'});
  await worker.send(createFrame(0, {isKeyFrame: true}), createFrame(1));
  worker.say({type: 'ready'});
  assert.deepStrictEqual(worker.commands, ['start', 'fresh', 'fresh']);
  await worker.send(createFrame(2), createFrame(3), createFrame(0, {isKeyFrame: true}));
  assert.deepStrictEqual(worker.toApp, [0, 1, 0]);
});

test('puts swapped frames in order', async () => {
  const worker = startWorker();
  worker.say({type: 'ready'});
  await worker.send(createFrame(0, {isKeyFrame: true}),
      ...[1, 4, 3, 2, 2, 5].map((n) => createFrame(n)));
  assert.deepStrictEqual(worker.toApp, range(0, 6));
});

test('accepts frames that no other frame builds on', async () => {
  const worker = startWorker();
  worker.say({type: 'ready'});
  const next = createFrame(2);
  next.number = 'after';
  next.timestamp += 750;
  await worker.send(createFrame(0, {isKeyFrame: true}), createFrame(1),
      createFrame(2, {isReference: false}), next, createFrame(3));
  assert.deepStrictEqual(worker.toApp, [0, 1, 2, 'after', 3]);
});

for (const numberBits of [4, 5, 6, 8, 16]) for (const lostCount of [1, 2, 3, 5, 12, 20]) {
  test(`asks for a key frame when ${lostCount} frames stay lost (${numberBits} bits)`, async () => {
    const worker = startWorker();
    worker.say({type: 'ready'});
    await worker.send(createFrame(0, {isKeyFrame: true, numberBits}),
        ...range(1, 10).map((n) => createFrame(n, {numberBits})));
    const requestsBefore = worker.keyFrameRequests;
    await worker.send(...range(10 + lostCount, 100).map((n) => createFrame(n, {numberBits})));
    assert.deepStrictEqual(worker.toApp, range(0, 10));
    assert.ok(worker.keyFrameRequests > requestsBefore);

    await worker.send(createFrame(0, {isKeyFrame: true, numberBits}), createFrame(1, {numberBits}));
    assert.deepStrictEqual(worker.toApp.slice(10), [0, 1]);
  });
}

test('WebView plays on when the app reports a failure', async () => {
  const worker = startWorker();
  worker.say({type: 'ready'});
  await worker.send(createFrame(0, {isKeyFrame: true}), createFrame(1));
  worker.say({type: 'failed'});
  const keyFrame = createFrame(0, {isKeyFrame: true});
  const keyFrameData = keyFrame.data;
  await worker.send(createFrame(2), keyFrame);
  assert.strictEqual(worker.pageMessageTypes().at(-1), 'off');
  assert.strictEqual(worker.toWebView.at(-1).data, keyFrameData);
});

test('WebView plays on after an error in the worker', async () => {
  const worker = startWorker({
    standInFrameClass: class { constructor() { throw new Error('not allowed'); } }
  });
  worker.say({type: 'ready'});
  await worker.send(createFrame(0, {isKeyFrame: true}), ...range(1, 100).map((n) => createFrame(n)));
  assert.strictEqual(worker.pageMessageTypes().at(-1), 'off');
  assert.deepStrictEqual(worker.commands, ['start', 'fresh', 'stop']);
  assert.ok(worker.keyFrameRequests >= 2);
  const lastFrame = createFrame(0, {isKeyFrame: true});
  await worker.send(lastFrame);
  assert.strictEqual(worker.toWebView.at(-1), lastFrame);
});

test('tells the page that a stream ended, not that WebView plays it', async () => {
  const worker = startWorker();
  worker.say({type: 'ready'});
  await worker.send(createFrame(0, {isKeyFrame: true}), createFrame(1));
  worker.end();
  await settle();
  assert.strictEqual(worker.pageMessageTypes().at(-1), 'ended');
  assert.deepStrictEqual(worker.commands, ['start', 'fresh', 'stop']);
});

test('leaves other codecs to WebView', async () => {
  const worker = startWorker();
  worker.say({type: 'ready'});
  const frame = createFrame(0, {isKeyFrame: true});
  frame.getMetadata = () => ({mimeType: 'video/AV1'});
  await worker.send(frame);
  assert.deepStrictEqual(worker.toApp, []);
  assert.strictEqual(worker.toWebView[0], frame);
  assert.deepStrictEqual(worker.commands, ['start', 'fresh', 'stop']);
});

test('tells how many frames a second the server makes', async () => {
  const worker = startWorker();
  worker.say({type: 'ready'});
  const send = async (from, to, ticks) => {
    for (const n of range(from, to)) {
      const frame = createFrame(n, {isKeyFrame: n === 0});
      frame.timestamp = (4294960000 + n * ticks) >>> 0;      // passes 2^32
      await worker.send(frame);
    }
    worker.say({type: 'stats', shownFps: 20});
    return worker.toPage.at(-1).sentFps;
  };
  assert.strictEqual(Math.round(await send(0, 60, 1500)), 60);
  assert.strictEqual(await send(60, 60, 1500), null);
});

test('is not misled by lost frames', async () => {
  const worker = startWorker();
  worker.say({type: 'ready'});
  const numbers = [0, 1, 2, 3, 40, 41, 42];
  for (const n of numbers) {
    const frame = createFrame(n, {isKeyFrame: n === 0 || n === 40});
    delete frame.timestamp;                   // then the metadata has it
    frame.getMetadata = () => ({mimeType: 'video/H264', rtpTimestamp: n * 3000});
    await worker.send(frame);
  }
  worker.say({type: 'stats', shownFps: 20});
  assert.strictEqual(Math.round(worker.toPage.at(-1).sentFps), 30);
});
