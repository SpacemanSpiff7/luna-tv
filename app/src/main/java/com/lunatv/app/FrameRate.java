package com.lunatv.app;

/** The frame rates Luna's server accepts. The names are saved, so keep them. */
enum FrameRate {
    AUTOMATIC("Automatic", 0),                    // see MainActivity.getFrameRate()
    FPS_60("60 fps", 60),
    FPS_50("50 fps", 50),
    FPS_30("30 fps", 30);

    private final String label;
    /** 0 is automatic. */
    final int framesPerSecond;

    FrameRate(String label, int framesPerSecond) {
        this.label = label;
        this.framesPerSecond = framesPerSecond;
    }

    @Override
    public String toString() {
        return label;
    }
}
