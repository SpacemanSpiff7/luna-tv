package com.lunatv.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;

import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;

public class DecoderStatsTest {

    private final DecoderStats stats = new DecoderStats();

    private JSONObject decodeFrames(long from, long to, long decodeMicros) {
        for (long now = from; now < to; now += 20) {
            stats.onFrameShown();
            JSONObject report = stats.onFrameDecoded(decodeMicros, now, 1920, 1080);
            if (report != null) return report;
        }
        return null;
    }

    @Test
    public void reportsOnceASecondAfterWarmingUp() throws JSONException {
        stats.reset(0);
        assertNull(decodeFrames(0, 2500, 8000));
        JSONObject report = decodeFrames(2500, 2520, 8000);
        assertNotNull(report);
        assertEquals("stats", report.getString("type"));
        assertEquals(50, report.getDouble("shownFps"), 1);
        assertEquals(50, report.getDouble("decodedFps"), 1.1);
        assertEquals(8, report.getDouble("decodeMs"), 0.01);
        assertEquals(1080, report.getInt("height"));
    }

    @Test
    public void reportsADecoderThatNeverCatchesUp() {
        stats.reset(0);
        assertNull(decodeFrames(0, 5000, 90_000));
        assertNotNull(decodeFrames(5000, 6020, 90_000));
    }
}
