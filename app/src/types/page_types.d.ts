// Types for the page scripts in app/src/main/assets. Editors use them, and
// `npx -p typescript@7 tsc -p jsconfig.json` checks them. Not part of the app.

/** Made by MainActivity.createPageSettings(). */
interface LunaTvSettings {
  /** In bits per second, 0 is none. */
  maxBitrate: number;
  isBitrateLimitAutomatic: boolean;
  frameRate: number;
  /** For when WebView can't hand over its video to the native player. */
  frameRateInWebView: number;
  /** Times 10, or 0 if unknown. */
  maxH264Level: number;
  /** The major version, or 0 if unknown. */
  webViewVersion: number;
  /** h264_frames.js and video_worker.js. */
  videoWorkerSource: string;
}

interface Window {
  lunaTvSettings?: LunaTvSettings;
  lunaTvSettingsStarted?: boolean;
  /** Added by NativeVideo.java while the native player is switched on. */
  lunaTvVideo?: {postMessage(message: string, ports?: MessagePort[]): void};
  /** Set by luna_settings.js for the automatic bitrate limit. */
  lunaTvOnDecoderStats?: (decoderStats: DecoderStats) => void;
  /** Likewise, for when WebView's player takes over a stream. */
  lunaTvOnWebViewPlays?: () => void;
  /** Set by video_path.js, only if this WebView can hand over its video. */
  lunaTvVideoState?: {isNative: boolean, decoderStats: DecoderStats | null};
}

/** Chrome's older API for encoded frames. */
interface RTCRtpReceiver {
  createEncodedStreams?(): {readable: ReadableStream, writable: WritableStream};
}

/** What a module of Luna exports. The names are shortened, so nothing is known. */
type LunaModule = Record<string, any>;

type ModuleFactory = (
    this: unknown, module: {exports: LunaModule}, exports: LunaModule, moduleLoader: ModuleLoader
) => void;

/** webpack's function to get a module, with the source of all modules in m. */
interface ModuleLoader {
  (moduleId: string): LunaModule;
  m: Record<string, ModuleFactory>;
}

type WebpackChunk = [
  ids: string[], modules: Record<string, ModuleFactory>, run?: (moduleLoader: ModuleLoader) => void];

/** A change to one of Luna's modules. */
interface Adjustment {
  description: string;
  sourceText: string;
  apply(lunaModule: LunaModule): void;
}
