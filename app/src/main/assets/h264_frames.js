// @ts-check
// Reads the frame numbers of H.264 frames, and puts frames in order with them.
// Runs in the worker, in front of video_worker.js. Uses nothing of the browser.

const NAL_TYPE_SLICE = 1;
const NAL_TYPE_KEY_SLICE = 5;
const NAL_TYPE_SPS = 7;
const PROFILES_WITH_CHROMA_INFO = [100, 110, 122, 244];
const MAX_HELD_FRAMES = 12;
const RTP_TICKS_PER_SECOND = 90000;           // for all video

/**
 * @typedef {object} FrameInfo
 * @property {number} frameNumber       -1 if unknown
 * @property {number} frameNumberBits   the number starts again at 2 to this power
 * @property {boolean} isReference      whether later frames build on this one
 */
/**
 * @typedef {object} FrameContent
 * @property {ArrayBuffer} data
 * @property {boolean} isKeyFrame
 * @property {number} [timestamp]       when it was made, in RTP ticks
 */
/** @typedef {FrameInfo & FrameContent} EncodedFrame */

/**
 * Reads the bits of a NAL unit, which hold H.264's headers.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 */
function createBitReader(bytes, start, end) {
  /** @type {number[]} */
  const payload = [];
  let zeroCount = 0;
  let bitPosition = 0;
  for (let i = start; i < end; i++) {
    if (zeroCount >= 2 && bytes[i] === 3) { zeroCount = 0; continue; }
    zeroCount = bytes[i] === 0 ? zeroCount + 1 : 0;
    payload.push(bytes[i]);
  }
  /** @param {number} count */
  function readBits(count) {
    let value = 0;
    for (; count > 0; count--, bitPosition++) {
      const bit = (payload[bitPosition >> 3] >> (7 - (bitPosition & 7))) & 1;
      value = value * 2 + bit;
    }
    return value;
  }
  function readExpGolomb() {
    let leadingZeros = 0;
    while (leadingZeros < 32 && !readBits(1)) leadingZeros++;
    return Math.pow(2, leadingZeros) - 1 + readBits(leadingZeros);
  }
  return {readBits, readExpGolomb};
}

/**
 * How many bits a frame number has in this stream, or 0 if that can't be told.
 * @param {Uint8Array} bytes
 * @param {number} spsStart
 */
function readFrameNumberBits(bytes, spsStart) {
  const reader = createBitReader(bytes, spsStart, Math.min(bytes.length, spsStart + 80));
  const profile = reader.readBits(8);
  reader.readBits(16);                        // constraints, level
  reader.readExpGolomb();                     // SPS id
  if (PROFILES_WITH_CHROMA_INFO.includes(profile)) {
    const chromaFormat = reader.readExpGolomb();
    if (chromaFormat === 3) return 0;
    reader.readExpGolomb();                   // luma bit depth
    reader.readExpGolomb();                   // chroma bit depth
    reader.readBits(1);
    const hasScalingLists = reader.readBits(1);
    if (hasScalingLists) return 0;            // no loss check then
  }
  return reader.readExpGolomb() + 4;
}

/** Reads the frame number, so losses can be noticed. */
class FrameInspector {
  constructor() {
    this.frameNumberBits = 0;                 // from the last key frame
  }

  /**
   * @param {Uint8Array} bytes
   * @returns {FrameInfo}
   */
  inspect(bytes) {
    for (let i = 0; i + 6 < bytes.length; i++) {
      const isStartCode = bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1;
      if (!isStartCode) continue;
      const nalHeader = bytes[i + 3];
      const nalType = nalHeader & 31;
      if (nalType === NAL_TYPE_SPS) {
        this.frameNumberBits = readFrameNumberBits(bytes, i + 4);
      } else if (nalType === NAL_TYPE_SLICE || nalType === NAL_TYPE_KEY_SLICE) {
        const reader = createBitReader(bytes, i + 4, Math.min(bytes.length, i + 40));
        reader.readExpGolomb();               // first macroblock
        reader.readExpGolomb();               // slice type
        reader.readExpGolomb();               // PPS id
        return {
          frameNumber: this.frameNumberBits ? reader.readBits(this.frameNumberBits) : -1,
          frameNumberBits: this.frameNumberBits,
          isReference: (nalHeader & 0x60) !== 0
        };
      }
      i += 3;
    }
    return {frameNumber: -1, frameNumberBits: this.frameNumberBits, isReference: true};
  }
}

/**
 * Whether a frame was made after another one. The times start again at 2^32.
 * @param {EncodedFrame} frame
 * @param {EncodedFrame} other
 */
function isNewer(frame, other) {
  if (frame.timestamp === undefined || other.timestamp === undefined) return true;
  const ticks = (frame.timestamp - other.timestamp) >>> 0;
  return ticks > 0 && ticks < 2 ** 31;
}

/**
 * Lost packets are repaired late, so frames may arrive swapped. Their times tell
 * the order, and their numbers tell whether one is missing. The numbers alone
 * are not enough: they can start again after only 16 frames, so after a loss an
 * old number comes back.
 */
class FrameOrderer {
  /**
   * @param {(frame: EncodedFrame) => void} post  gets the frames in order
   * @param {() => void} requestKeyFrame          called when a frame stays lost
   */
  constructor(post, requestKeyFrame) {
    this.post = post;
    this.requestKeyFrame = requestKeyFrame;
    this.isWaitingForKeyFrame = false;
    /** @type {EncodedFrame | null} */
    this.lastFrame = null;
    /** @type {EncodedFrame[]} */
    this.heldFrames = [];                     // oldest first
  }

  /** @param {{isWaitingForKeyFrame: boolean}} state */
  reset({isWaitingForKeyFrame}) {
    this.isWaitingForKeyFrame = isWaitingForKeyFrame;
    this.heldFrames = [];
  }

  /** @param {EncodedFrame} frame */
  add(frame) {
    if (frame.isKeyFrame) {
      this.reset({isWaitingForKeyFrame: false});
      this.postInOrder(frame);
      return;
    }
    if (this.isWaitingForKeyFrame) {
      this.requestKeyFrame();
      return;
    }
    if (frame.frameNumber < 0) {
      this.postInOrder(frame);
      return;
    }
    if (this.lastFrame && !isNewer(frame, this.lastFrame)) return;  // a late duplicate
    const position = this.heldFrames.findIndex((held) => !isNewer(frame, held));
    this.heldFrames.splice(position < 0 ? this.heldFrames.length : position, 0, frame);
    this.postHeldFrames();
    if (this.heldFrames.length > MAX_HELD_FRAMES) {
      this.reset({isWaitingForKeyFrame: true});
      this.requestKeyFrame();
    }
  }

  /** Sends the held frames, up to the first gap. */
  postHeldFrames() {
    while (this.heldFrames.length) {
      const frame = this.heldFrames[0];
      const isDuplicate = this.lastFrame && !isNewer(frame, this.lastFrame);
      if (!isDuplicate && !this.isNext(frame)) return;
      this.heldFrames.shift();
      if (!isDuplicate) this.postInOrder(frame);
    }
  }

  /** @param {EncodedFrame} frame */
  isNext(frame) {
    if (!this.lastFrame) return true;
    const range = 2 ** frame.frameNumberBits;
    const distance = (frame.frameNumber - this.lastFrame.frameNumber + range) % range;
    return distance === 1 || (distance === 0 && !this.lastFrame.isReference);
  }

  /** @param {EncodedFrame} frame */
  postInOrder(frame) {
    this.lastFrame = frame;
    this.post(frame);
  }
}

/**
 * Measures how many frames a second Luna's server makes, by the times it puts on
 * them. When they arrive doesn't matter, nor does what gets lost on the way.
 */
class SentRateMeter {
  constructor() {
    /** @type {number | undefined} */
    this.lastTimestamp = undefined;
    this.frameCount = 0;
    this.tickCount = 0;
  }

  /** @param {EncodedFrame} frame  in order */
  add({timestamp, isKeyFrame}) {
    // Frames may be missing before a key frame.
    if (timestamp !== undefined && this.lastTimestamp !== undefined && !isKeyFrame) {
      this.tickCount += (timestamp - this.lastTimestamp) >>> 0;   // starts again at 2^32
      this.frameCount++;
    }
    this.lastTimestamp = timestamp;
  }

  /** The rate since the last call, or null if it can't be told. */
  takeFps() {
    const fps = this.tickCount ? this.frameCount * RTP_TICKS_PER_SECOND / this.tickCount : null;
    this.frameCount = this.tickCount = 0;
    return fps;
  }
}
