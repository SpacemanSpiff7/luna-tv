package com.lunatv.app;

import org.json.JSONException;
import org.json.JSONObject;

/** Sums up once a second how the decoder is doing, for the page. */
class DecoderStats {

    private static final int REPORT_INTERVAL_MILLIS = 1000;
    private static final int MIN_WARM_UP_MILLIS = 1500;
    private static final int MAX_WARM_UP_MILLIS = 5000;
    private static final int WARM_DECODE_MICROS = 30_000;

    private long openedAt;
    private long startedAt;
    private boolean isWarmingUp;
    private int decodedCount;
    private int shownCount;
    private long decodeMicrosSum;
    private long longestDecodeMicros;

    /** A new decoder was opened. Times are in milliseconds, on any clock. */
    void reset(long now) {
        openedAt = now;
        isWarmingUp = true;
        startInterval(now);
    }

    void onFrameShown() {
        shownCount++;
    }

    /** Returns the report if a second is over, else null. */
    JSONObject onFrameDecoded(long decodeMicros, long now, int videoWidth, int videoHeight) {
        if (isWarmingUp) {
            // Working off the frames that piled up while the decoder opened says
            // nothing about its speed. A decoder that never catches up is slow.
            long openMillis = now - openedAt;
            if (openMillis < MIN_WARM_UP_MILLIS || (decodeMicros > WARM_DECODE_MICROS
                    && openMillis < MAX_WARM_UP_MILLIS)) return null;
            isWarmingUp = false;
            startInterval(now);
        }
        decodedCount++;
        decodeMicrosSum += decodeMicros;
        longestDecodeMicros = Math.max(longestDecodeMicros, decodeMicros);
        if (now - startedAt < REPORT_INTERVAL_MILLIS) return null;
        JSONObject report = createReport((now - startedAt) / 1000.0, videoWidth, videoHeight);
        startInterval(now);
        return report;
    }

    private void startInterval(long now) {
        startedAt = now;
        decodedCount = shownCount = 0;
        decodeMicrosSum = longestDecodeMicros = 0;
    }

    // The page's side of this is the DecoderStats type in video_worker.js.
    private JSONObject createReport(double seconds, int videoWidth, int videoHeight) {
        try {
            return new JSONObject()
                    .put("type", "stats")
                    .put("decodedFps", decodedCount / seconds)
                    .put("shownFps", shownCount / seconds)
                    .put("decodeMs", decodeMicrosSum / 1000.0 / decodedCount)
                    .put("longestDecodeMs", longestDecodeMicros / 1000.0)
                    .put("width", videoWidth)
                    .put("height", videoHeight);
        } catch (JSONException e) {
            throw new IllegalStateException(e);   // only for infinite numbers
        }
    }
}
