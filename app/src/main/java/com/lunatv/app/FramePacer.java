package com.lunatv.app;

/**
 * Decides which decoded frames to show, one per screen refresh. Frames arrive
 * unevenly, and showing them at once would drop one whenever two land in the
 * same refresh.
 */
class FramePacer {

    private static final int MAX_WAITING_FRAMES = 3;
    private static final int MAX_SPARE_REFRESHES = 60;

    private int spareRefreshes;

    void reset() {
        spareRefreshes = 0;
    }

    /**
     * To be called once per screen refresh.
     *
     * @return how many of the oldest waiting frames to skip
     */
    int countFramesToSkip(int waitingFrames) {
        // A frame that was left waiting for a whole second is pure delay.
        spareRefreshes = waitingFrames > 1 ? spareRefreshes + 1 : 0;
        boolean skipSpareFrame = spareRefreshes >= MAX_SPARE_REFRESHES;
        if (skipSpareFrame) spareRefreshes = 0;
        return Math.max(0, waitingFrames - (skipSpareFrame ? 1 : MAX_WAITING_FRAMES));
    }
}
