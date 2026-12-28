# Luna TV

Android TV WebView wrapper for Amazon Luna cloud gaming. Targets Sony Bravia TVs with Xbox controllers over Bluetooth.

## Build

```bash
./gradlew assembleRelease
```

Tests, also run by CI:

```bash
./gradlew testReleaseUnitTest
node --test app/src/test/js/*.test.js
npx -p typescript@7 tsc -p jsconfig.json    # types of the page scripts, not in CI
```

CI runs on GitHub Actions — push to `main` triggers build + APK artifact upload + GitHub Release.

No local Android SDK required; CI handles everything. If building locally, you need JDK 17 + Android SDK platform 34.

## Architecture

Single Activity (`MainActivity.java`) plus `NativeVideo.java` (with `FramePacer.java`, `DecoderStats.java` and `ScreenModes.java`), `StreamPriorities.java` and `UpdateChecker.java`, single layout. No fragments, no ViewModels.

### Why these choices matter

- **Desktop Chrome UA**: Luna rejects WebView UA (`wv` token) and serves unusable mobile layouts for mobile UAs
- **X-Requested-With removal**: second WebView detection vector; removed via `WebSettingsCompat`
- **Third-party cookies**: Amazon auth bounces across subdomains; without them, login loops
- **Widevine DRM**: `onPermissionRequest` auto-grants `PROTECTED_MEDIA_ID` for game streams
- **HTML5 fullscreen**: WebView ignores fullscreen requests by default; `onShowCustomView`/`onHideCustomView` swap views
- **Dual immersive mode**: `WindowInsetsController` (API 30+) and legacy flags (API 28-29)
- **Back = Xbox B**: exit fullscreen → goBack() → exit app (handled on key-up so long-press can open settings)
- **Fullscreen API spoof**: JS injection makes Luna think page is already fullscreen
- **1920px viewport**: `setUseWideViewPort` + `setInitialScale` force a 1920px CSS layout viewport in desktop/TV modes; TVs report high densities that otherwise give Luna a ~960px viewport and oversized UI
- **Display modes**: settings dialog (MENU key or long-press Back) switches UA between Desktop/Samsung TV/LG webOS/Mobile, persisted in SharedPreferences
- **In-app updates**: `UpdateChecker` polls GitHub Releases daily, downloads the APK to cache, installs via FileProvider. Requires CI to sign with a persistent keystore (`DEBUG_KEYSTORE_B64` secret) or signatures mismatch and updates fail
- **Release build, debug key**: debuggable apps run WebView's Java code unoptimised, which costs frames on slow boxes. The key stays the same so updates still install
- **Native video**: `video_path.js` takes Luna's encoded H.264 frames in an `RTCRtpScriptTransform` worker (`h264_frames.js` + `video_worker.js`) and posts them to `NativeVideo`, which decodes them onto a SurfaceView behind the transparent WebView. WebView gets stand-ins so WebRTC and Luna still see a running stream: a fixed blank picture per key frame, else a 6-byte marker once a second. The markers go in through Chrome's older `createEncodedStreams()`, because a script transform only takes back its own frames. WebViews before 159 need a marker for every frame; on a busy box those pile up and Luna shows a false network warning. `getStats()` is corrected to describe the real decoder. Any failure, in Java or in the worker, hands the stream back to WebView at the next key frame. Old WebViews without the needed APIs just keep their own player
- **Frame pacing**: `FramePacer` shows one frame per screen refresh and holds at most 3 waiting frames. A bigger cushion is smoother but adds input latency
- **Page scripts**: assets run as document-start scripts, before Luna's own code. `luna_settings.js` gets Luna's module loader from its webpack chunk list and sets values on Luna's own stores (`debugState.bitrateOverride`, `StreamingMetricsStore`, the display defaults, the H.264 level check), so no browser function is replaced. `video_path.js` extends one browser class, `RTCPeerConnection`, because Luna keeps its connection private. Luna loads its streaming modules only when a game opens, so those are adjusted right after Luna runs them; never run one early, its dependencies may be missing. A Luna update can turn an adjustment into a no-op; the console then says which one
- **Leaving CPU for the stream**: a TV box can be ~80% busy during a game, so whatever waits its turn drops frames. While the native player runs, `StreamPriorities` raises WebView's network thread (it runs in this app; waiting overflows the socket and loses packets) and lowers its helper threads. WebRTC's own threads are in WebView's separate process and can't be changed. `luna_settings.js` also leaves out Luna's silent microphone track and saves its metrics as one group per 10 s
- **H.264 level**: Luna asks the browser which level it can play and WebView wrongly accepts 5.2. `luna_settings.js` answers with the limit of the real decoder instead.
- **Frame rate**: Luna's server sends as many frames as the refresh rate the page reports (30, 50 or 60; other values fall back to 60). `MainActivity.getFrameRate()` picks it: 60 on Ethernet, else 50 if the screen has a 50 Hz mode, else 30. `luna_settings.js` requests it and tells `NativeVideo`, which switches the screen mode if needed (`ScreenModes`) and spaces the frames evenly (`FramePacer`). Where WebView can't hand over its video, Automatic is 60 or 30
- **Video limit**: automatic by default. `video_path.js` passes the native player's figures to `luna_settings.js`, which lowers the bitrate limit one step (20, 15, 10 Mbps) after five seconds with under 85% of the expected frames shown within two minutes. Expected is the requested rate, or less if the server makes fewer frames (`SentRateMeter`, from the RTP timestamps). WebRTC's own buffer figures only describe the stand-ins, so don't use those. It sends the change with Luna's `sendDebugDisplayConfigUpdate()` and remembers it in `localStorage` for a week. Without the native player nothing measures this, so the limit is 15 Mbps, also when WebView takes over during a game
- **Script parameters**: `MainActivity` passes them in `window.lunaTvSettings`, on `NativeVideo.LUNA_HOST` pages only; the page scripts do nothing without it. Types are in `app/src/types/page_types.d.ts`

### Gamepad

W3C Gamepad API works natively in WebView over HTTPS. No Java-side gamepad code needed.

## File Map

```
app/src/main/
├── AndroidManifest.xml          # TV features, permissions, config changes
├── assets/
│   ├── video_path.js            # Page side of the native player: hook, visibility, statistics
│   ├── video_worker.js          # Hands encoded frames to NativeVideo
│   ├── h264_frames.js           # Frame numbers and frame order, for the worker
│   └── luna_settings.js         # Adjustments to Luna's own settings objects
├── java/com/lunatv/app/
│   ├── MainActivity.java        # WebView, cookies, DRM, fullscreen, immersive, settings dialog
│   ├── NativeVideo.java         # MediaCodec + SurfaceView player for the game video
│   ├── FramePacer.java          # Which decoded frames to show
│   ├── DecoderStats.java        # Decoder figures for the page
│   ├── ScreenModes.java         # Screen refresh rate during a game
│   ├── FrameRate.java, VideoLimit.java  # Choices in the settings dialog
│   ├── StreamPriorities.java    # Thread priorities during a game
│   └── UpdateChecker.java       # GitHub Releases polling + APK download/install
└── res/
    ├── layout/activity_main.xml # FrameLayout: WebView + error overlay
    ├── drawable/                 # TV banner, launcher icons
    ├── values/                  # Theme (NoActionBar, black bg), strings, colors
    └── xml/file_paths.xml       # FileProvider paths for APK install
```

## Dependencies

- `androidx.appcompat:appcompat:1.6.1`
- `androidx.webkit:webkit:1.8.0`
- `androidx.leanback:leanback:1.0.0`

compileSdk 34, minSdk 28, targetSdk 34. Java 11 source. AGP 8.2.2, Gradle 8.4.

## Tested On

Sony Bravia, Android TV 9, Xbox controller over Bluetooth.
Native video: Strong SRT 420 (Amlogic S905Y4), Android TV 14.
