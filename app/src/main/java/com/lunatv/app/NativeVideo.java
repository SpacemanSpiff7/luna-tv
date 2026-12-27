package com.lunatv.app;

import android.app.Activity;
import android.graphics.Color;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.media.MediaFormat;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Process;
import android.os.SystemClock;
import android.util.Log;
import android.view.Choreographer;
import android.view.Gravity;
import android.view.Surface;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.webkit.WebView;
import android.widget.FrameLayout;

import androidx.annotation.NonNull;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebMessagePortCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import org.json.JSONObject;

import java.nio.ByteBuffer;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.Collections;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

/**
 * Decodes Luna's H.264 stream straight onto a SurfaceView behind the WebView.
 *
 * WebView copies each video frame through the GPU twice (its own compositor,
 * then the app window), which slow TV boxes can't do at 1080p60. A SurfaceView
 * goes to the display's video plane without touching the GPU.
 *
 * The page side is assets/video_path.js: a worker sends complete encoded frames
 * over a message port. If anything fails here it is told so, and it hands the
 * stream back to WebView's own player.
 */
class NativeVideo {

    private static final String TAG = "LunaTV";
    private static final String MIME = MediaFormat.MIMETYPE_VIDEO_AVC;
    // 1.5 seconds: some decoders need most of one to deliver their first frame.
    // Showing more than that late is worse than skipping to a new key frame.
    private static final int MAX_QUEUED_FRAMES = 90;
    // A decoder that takes frames but never shows any, e.g. of an unknown kind.
    private static final long MAX_SILENCE_MILLIS = 3000;
    private static final int MAX_DECODER_RESTARTS = 3;
    // A decoder that ran this long before it got stuck may be restarted afresh.
    private static final long RESTARTS_FORGOTTEN_MILLIS = 60_000;
    private static final String BRIDGE = "lunaTvVideo";
    // luna.amazon.com, .es, .co.uk, .com.au, ...
    static final Pattern LUNA_HOST =
            Pattern.compile("luna\\.amazon\\.(com|[a-z]{2}|com?\\.[a-z]{2})");

    private final FrameLayout root;
    private final WebView webView;
    private final SurfaceView surfaceView;
    private boolean isBridgeOffered;
    // Owns every field below, the codec and the message port callbacks.
    private final HandlerThread decoderThread =
            new HandlerThread("NativeVideo", Process.THREAD_PRIORITY_URGENT_DISPLAY);
    private final Handler decoderHandler;
    private final StreamPriorities streamPriorities = new StreamPriorities();
    private final ScreenModes screenModes;

    private WebMessagePortCompat pagePort;
    private Surface surface;
    private MediaCodec codec;
    private boolean isRequested;
    private final ArrayDeque<byte[]> queuedFrames = new ArrayDeque<>();
    private final ArrayDeque<Integer> freeInputBuffers = new ArrayDeque<>();
    private final ArrayDeque<Integer> decodedFrames = new ArrayDeque<>();
    private Choreographer choreographer;
    private int streamFrameRate = 60;
    private int restartCount;
    // When the oldest frame came in that nothing has come out for yet, or 0.
    private long waitingSince;
    // How often the page was asked to start afresh and hasn't yet. What it sent
    // before that is out of date, and a new decoder can't use it.
    private int unansweredReadies;
    private long askedAt;
    private long refreshNanos;
    private long lastTimestampUs;

    private final FramePacer framePacer = new FramePacer();
    private final DecoderStats decoderStats = new DecoderStats();
    private long codecOpenedAt;
    private int videoWidth;
    private int videoHeight;

    NativeVideo(Activity activity, FrameLayout root, WebView webView) {
        this.root = root;
        this.webView = webView;
        decoderThread.start();
        decoderHandler = new Handler(decoderThread.getLooper());
        screenModes = new ScreenModes(activity, this::updateScreenTiming, decoderHandler);
        surfaceView = new SurfaceView(activity);
        surfaceView.setVisibility(View.GONE);
        surfaceView.setFocusable(false);
        surfaceView.getHolder().addCallback(new SurfaceHolder.Callback() {
            @Override
            public void surfaceCreated(@NonNull SurfaceHolder holder) {
                Surface newSurface = holder.getSurface();
                decoderHandler.post(() -> {
                    surface = newSurface;
                    openCodec();
                });
            }

            @Override
            public void surfaceChanged(@NonNull SurfaceHolder holder, int format,
                                       int width, int height) { }

            @Override
            public void surfaceDestroyed(@NonNull SurfaceHolder holder) {
                // The codec must let go of the surface before this returns. When
                // the app comes back, surfaceCreated() opens a new one.
                runAndWait(() -> {
                    surface = null;
                    closeCodec();
                });
            }
        });
        root.addView(surfaceView, 0, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT, Gravity.CENTER));
    }

    /** The highest H.264 level this device's decoder accepts, times 10, or 0 if unknown. */
    static int getMaxH264Level() {
        for (MediaCodecInfo codecInfo
                : new MediaCodecList(MediaCodecList.REGULAR_CODECS).getCodecInfos()) {
            if (codecInfo.isEncoder()
                    || !Arrays.asList(codecInfo.getSupportedTypes()).contains(MIME)) continue;
            // The first match is the one createDecoderByType() picks.
            int maxLevel = 0;
            for (MediaCodecInfo.CodecProfileLevel supported
                    : codecInfo.getCapabilitiesForType(MIME).profileLevels) {
                maxLevel = Math.max(maxLevel, supported.level);
            }
            // Luna only asks about these three, and otherwise uses 4.2.
            if (maxLevel >= MediaCodecInfo.CodecProfileLevel.AVCLevel52) return 52;
            if (maxLevel >= MediaCodecInfo.CodecProfileLevel.AVCLevel51) return 51;
            if (maxLevel >= MediaCodecInfo.CodecProfileLevel.AVCLevel5) return 50;
            return maxLevel > 0 ? 42 : 0;
        }
        return 0;
    }

    /**
     * Offers the bridge to pages loaded from now on, or takes it away. Without it
     * the page keeps WebView's player.
     */
    void setEnabled(boolean enabled) {
        if (enabled == isBridgeOffered) return;
        if (!enabled) {
            WebViewCompat.removeWebMessageListener(webView, BRIDGE);
            isBridgeOffered = false;
            return;
        }
        for (String feature : new String[] {
                WebViewFeature.WEB_MESSAGE_LISTENER,
                WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER,
                WebViewFeature.WEB_MESSAGE_PORT_POST_MESSAGE,
                WebViewFeature.WEB_MESSAGE_PORT_SET_MESSAGE_CALLBACK}) {
            if (!WebViewFeature.isFeatureSupported(feature)) return;
        }
        WebViewCompat.addWebMessageListener(webView, BRIDGE, Collections.singleton("*"),
                (view, message, origin, isMainFrame, reply) -> {
                    String host = origin.getHost();
                    if (!isMainFrame || host == null
                            || !LUNA_HOST.matcher(host).matches()) return;
                    WebMessagePortCompat[] ports = message.getPorts();
                    String text = message.getData();
                    if (ports != null && ports.length == 1) {
                        decoderHandler.post(() -> listenToPage(ports[0]));
                    } else if (text != null && text.matches("frameRate:(30|50|60)")) {
                        int frameRate = Integer.parseInt(text.substring("frameRate:".length()));
                        decoderHandler.post(() -> streamFrameRate = frameRate);
                    }
                });
        isBridgeOffered = true;
    }

    /** The page that owned the stream is gone. */
    void stop() {
        decoderHandler.post(this::stopOnThread);
    }

    void destroy() {
        screenModes.destroy();
        runAndWait(() -> {
            isRequested = false;
            surface = null;                       // so that nothing opens it again
            closeCodec();
        });
        decoderThread.quitSafely();
        streamPriorities.destroy();
    }

    private void runAndWait(Runnable task) {
        CountDownLatch done = new CountDownLatch(1);
        if (!decoderHandler.post(() -> {
            task.run();
            done.countDown();
        })) return;
        try {
            // Bounded, so a stuck decoder can't hang the UI thread for good.
            if (!done.await(1, TimeUnit.SECONDS)) Log.w(TAG, "Decoder slow to stop");
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private void listenToPage(WebMessagePortCompat offeredPort) {
        pagePort = offeredPort;
        unansweredReadies = 0;
        offeredPort.setWebMessageCallback(decoderHandler,
                new WebMessagePortCompat.WebMessageCallbackCompat() {
                    @Override
                    public void onMessage(@NonNull WebMessagePortCompat from,
                                          WebMessageCompat message) {
                        if (offeredPort != pagePort || message == null) return;
                        if (message.getType() == WebMessageCompat.TYPE_ARRAY_BUFFER) {
                            onEncodedFrame(message.getArrayBuffer());
                        } else if ("start".equals(message.getData())) {
                            startOnThread();
                        } else if ("stop".equals(message.getData())) {
                            stopOnThread();
                        } else if ("fresh".equals(message.getData())) {
                            unansweredReadies--;
                        }
                    }
                });
    }

    /** Whether the screen can show each frame of such a stream equally long. */
    boolean canScreenMatch(int framesPerSecond) {
        return screenModes.canMatch(framesPerSecond);
    }

    private void updateScreenTiming() {
        float refreshRate = screenModes.getRefreshRate();
        refreshNanos = Math.round(1e9 / refreshRate);
        framePacer.setRates(streamFrameRate, refreshRate);
    }

    private void sendToPage(String type) {
        sendToPage(new JSONObject(Collections.singletonMap("type", type)));
    }

    /** Sends one of the messages that video_worker.js calls NativeMessage. */
    private void sendToPage(JSONObject message) {
        if (pagePort == null) return;
        try {
            pagePort.postMessage(new WebMessageCompat(message.toString()));
        } catch (RuntimeException e) {
            Log.w(TAG, "Video port closed", e);
        }
    }

    private void startOnThread() {
        isRequested = true;
        restartCount = 0;
        streamPriorities.start();
        int frameRate = streamFrameRate;
        root.post(() -> {
            screenModes.match(frameRate);
            webView.setBackgroundColor(Color.TRANSPARENT);
            surfaceView.setVisibility(View.VISIBLE);
        });
        closeCodec();
        openCodec();
    }

    private void stopOnThread() {
        if (!isRequested) return;
        isRequested = false;
        streamPriorities.stop();
        closeCodec();
        root.post(() -> {
            screenModes.restore();
            surfaceView.setVisibility(View.GONE);
            webView.setBackgroundColor(Color.BLACK);
        });
    }

    private void fallBackToWebView(String reason) {
        Log.w(TAG, "Native video off: " + reason);
        sendToPage("failed");
        stopOnThread();
    }

    private void openCodec() {
        if (!isRequested || surface == null || codec != null) return;
        choreographer = Choreographer.getInstance();
        try {
            MediaFormat format = MediaFormat.createVideoFormat(MIME, 1920, 1080);
            format.setInteger(MediaFormat.KEY_FRAME_RATE, streamFrameRate);
            format.setInteger(MediaFormat.KEY_PRIORITY, 0); // realtime
            format.setInteger(MediaFormat.KEY_OPERATING_RATE, 120);
            format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 2 * 1024 * 1024);
            codec = MediaCodec.createDecoderByType(MIME);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                    && codec.getCodecInfo().getCapabilitiesForType(MIME).isFeatureSupported(
                            MediaCodecInfo.CodecCapabilities.FEATURE_LowLatency)) {
                format.setInteger(MediaFormat.KEY_LOW_LATENCY, 1);
            }
            codec.setCallback(codecCallback, decoderHandler);
            codec.configure(format, surface, null, 0);
            codec.start();
            framePacer.reset();
            waitingSince = 0;
            updateScreenTiming();
            choreographer.postFrameCallback(onRefresh);
            codecOpenedAt = SystemClock.elapsedRealtime();
            decoderStats.reset(codecOpenedAt);
            Log.i(TAG, "Native video on: " + codec.getName());
            startAfresh();
        } catch (Exception e) {
            Log.w(TAG, "Native decoder", e);
            fallBackToWebView("no decoder");
        }
    }

    private void closeCodec() {
        queuedFrames.clear();
        freeInputBuffers.clear();
        decodedFrames.clear();
        if (codec == null) return;
        choreographer.removeFrameCallback(onRefresh);
        MediaCodec closingCodec = codec;
        codec = null;
        try {
            closingCodec.stop();
        } catch (IllegalStateException ignored) {
            // Already in the error state; release() is still valid.
        }
        closingCodec.release();
    }

    /** Drops all frames until the page has answered. It goes on with a key frame. */
    private void startAfresh() {
        queuedFrames.clear();
        unansweredReadies++;
        askedAt = SystemClock.elapsedRealtime();
        sendToPage("ready");
    }

    private void onEncodedFrame(byte[] data) {
        if (codec == null || unansweredReadies > 0) return;
        queuedFrames.add(data);
        long now = SystemClock.elapsedRealtime();
        if (askedAt != 0) {
            // The decoder got nothing in the meantime, so that doesn't count.
            if (waitingSince != 0) waitingSince += now - askedAt;
            askedAt = 0;
        }
        if (waitingSince == 0) waitingSince = now;
        // After a pause of this thread or the page, decoded frames may be waiting
        // in line behind this one. So look again once those had their turn.
        if (now - waitingSince > MAX_SILENCE_MILLIS) {
            decoderHandler.post(this::restartCodecIfSilent);
        }
        if (queuedFrames.size() > MAX_QUEUED_FRAMES) {
            // On a busy box, late frames can come all at once.
            Log.w(TAG, "Too many late frames, skipping them");
            startAfresh();
            return;
        }
        submitQueuedFrames();
    }

    private void restartCodecIfSilent() {
        long now = SystemClock.elapsedRealtime();
        if (codec == null || waitingSince == 0
                || now - waitingSince <= MAX_SILENCE_MILLIS) return;
        // Some decoders hang when WebView opens its own at the same moment.
        if (now - codecOpenedAt > RESTARTS_FORGOTTEN_MILLIS) restartCount = 0;
        if (restartCount++ < MAX_DECODER_RESTARTS) {
            Log.w(TAG, "Decoder stuck, restarting it");
            closeCodec();
            openCodec();
        } else {
            fallBackToWebView("decoder stuck");
        }
    }

    private void submitQueuedFrames() {
        try {
            while (codec != null && !queuedFrames.isEmpty() && !freeInputBuffers.isEmpty()) {
                int bufferIndex = freeInputBuffers.remove();
                byte[] data = queuedFrames.remove();
                ByteBuffer buffer = codec.getInputBuffer(bufferIndex);
                if (buffer == null || buffer.capacity() < data.length) {
                    fallBackToWebView("frame too big");
                    return;
                }
                buffer.clear();
                buffer.put(data);
                // The submit time doubles as a unique, rising timestamp.
                lastTimestampUs = Math.max(lastTimestampUs + 1, System.nanoTime() / 1000);
                codec.queueInputBuffer(
                        bufferIndex, 0, data.length, lastTimestampUs, 0);
            }
        } catch (IllegalStateException e) {
            fallBackToWebView("queue: " + e);
        }
    }

    /** Shows the frames that FramePacer picks. */
    private final Choreographer.FrameCallback onRefresh = new Choreographer.FrameCallback() {
        @Override
        public void doFrame(long frameTimeNanos) {
            if (codec == null) return;
            choreographer.postFrameCallback(this);
            try {
                int skipCount = framePacer.countFramesToSkip(decodedFrames.size());
                for (int i = 0; i < skipCount; i++) {
                    codec.releaseOutputBuffer(decodedFrames.remove(), false);
                }
                if (!framePacer.isFrameDue(decodedFrames.size())) return;
                // Aimed one refresh ahead. Aimed at the current one, frames often
                // miss it and then share the next with their successor.
                codec.releaseOutputBuffer(decodedFrames.remove(), frameTimeNanos + refreshNanos);
                decoderStats.onFrameShown();
            } catch (IllegalStateException e) {
                fallBackToWebView("render: " + e);
            }
        }
    };

    private final MediaCodec.Callback codecCallback = new MediaCodec.Callback() {
        @Override
        public void onInputBufferAvailable(@NonNull MediaCodec source, int bufferIndex) {
            if (source != codec) return;
            freeInputBuffers.add(bufferIndex);
            submitQueuedFrames();
        }

        @Override
        public void onOutputBufferAvailable(@NonNull MediaCodec source, int bufferIndex,
                                            @NonNull MediaCodec.BufferInfo info) {
            if (source != codec) return;
            decodedFrames.add(bufferIndex);
            waitingSince = 0;
            JSONObject report = decoderStats.onFrameDecoded(
                    System.nanoTime() / 1000 - info.presentationTimeUs,
                    SystemClock.elapsedRealtime(), videoWidth, videoHeight);
            if (report != null) sendToPage(report);
        }

        @Override
        public void onError(@NonNull MediaCodec source, @NonNull MediaCodec.CodecException e) {
            if (source == codec) fallBackToWebView("codec: " + e.getDiagnosticInfo());
        }

        @Override
        public void onOutputFormatChanged(@NonNull MediaCodec source,
                                          @NonNull MediaFormat format) {
            videoWidth = format.getInteger(MediaFormat.KEY_WIDTH);
            videoHeight = format.getInteger(MediaFormat.KEY_HEIGHT);
            if (format.containsKey("crop-right")) {
                videoWidth = format.getInteger("crop-right") + 1
                        - format.getInteger("crop-left");
                videoHeight = format.getInteger("crop-bottom") + 1
                        - format.getInteger("crop-top");
            }
            fitSurfaceTo(videoWidth, videoHeight);
        }
    };

    /** Same as CSS object-fit: contain. */
    private void fitSurfaceTo(int sourceWidth, int sourceHeight) {
        root.post(() -> {
            int screenWidth = root.getWidth();
            int screenHeight = root.getHeight();
            if (screenWidth == 0 || screenHeight == 0
                    || sourceWidth <= 0 || sourceHeight <= 0) return;
            float scale = Math.min((float) screenWidth / sourceWidth,
                    (float) screenHeight / sourceHeight);
            int fittedWidth = Math.round(sourceWidth * scale);
            int fittedHeight = Math.round(sourceHeight * scale);
            if (surfaceView.getWidth() == fittedWidth
                    && surfaceView.getHeight() == fittedHeight) return;
            FrameLayout.LayoutParams layout =
                    (FrameLayout.LayoutParams) surfaceView.getLayoutParams();
            layout.width = fittedWidth;
            layout.height = fittedHeight;
            surfaceView.setLayoutParams(layout);
        });
    }
}
