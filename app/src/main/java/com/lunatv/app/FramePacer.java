package com.lunatv.app;

/**
 * Decides which decoded frames to show, and when: one per screen refresh, or
 * fewer if the stream is slower. Frames arrive unevenly, and showing them at
 * once would drop one whenever two land in the same refresh.
 *
 * Per screen refresh, call countFramesToSkip() and then isFrameDue().
 */
class FramePacer {

    private static final int MAX_WAITING_FRAMES = 3;
    private static final int MAX_SPARE_REFRESHES = 60;

    private int spareRefreshes;
    private int framesPerSecond = 60;
    private float framesPerRefresh = 1;
    // Grows by the stream's frames per screen refresh; a frame is due at 1.
    private float frameTurn = 1;
    private boolean isFrameEarly;
    private int earlyFramesInARow;

    void reset() {
        spareRefreshes = 0;
        frameTurn = 1;
        isFrameEarly = false;
        earlyFramesInARow = 0;
    }

    void setRates(int framesPerSecond, float refreshRate) {
        this.framesPerSecond = framesPerSecond;
        framesPerRefresh = framesPerSecond / refreshRate;
    }

    /** Returns how many of the oldest waiting frames to skip. */
    int countFramesToSkip(int waitingFrames) {
        frameTurn += framesPerRefresh;
        // A frame that was left waiting for a whole second is pure delay.
        spareRefreshes = waitingFrames > 1 ? spareRefreshes + 1 : 0;
        boolean skipSpareFrame = spareRefreshes >= MAX_SPARE_REFRESHES;
        if (skipSpareFrame) spareRefreshes = 0;
        int maxWaitingFrames = skipSpareFrame ? 1
                : Math.max(2, Math.round(MAX_WAITING_FRAMES * Math.min(1, framesPerRefresh)));
        return Math.max(0, waitingFrames - maxWaitingFrames);
    }

    /**
     * Whether to show a frame now, or to hold it for its turn, when the stream is
     * slower than the screen. One late frame moves the turns back, so once every
     * frame has been early for a second, one is let through sooner to win that
     * delay back.
     */
    boolean isFrameDue(int waitingFrames) {
        if (waitingFrames == 0) {
            frameTurn = Math.min(1, frameTurn);
            return false;
        }
        boolean isItsTurn = frameTurn > 0.99f;
        if (!isItsTurn && earlyFramesInARow < framesPerSecond) {
            isFrameEarly = true;
            return false;
        }
        earlyFramesInARow = isFrameEarly && isItsTurn ? earlyFramesInARow + 1 : 0;
        isFrameEarly = false;
        frameTurn = Math.min(1, Math.max(0, frameTurn - 1));
        return true;
    }
}
