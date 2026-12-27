package com.lunatv.app;

/** The choices for Luna's video bitrate. The names are saved, so keep them. */
enum VideoLimit {
    AUTOMATIC("Automatic", 0),                    // see luna_settings.js
    MBPS_20("20 Mbps", 20),
    MBPS_15("15 Mbps", 15),
    MBPS_10("10 Mbps", 10),
    OFF("Off", 0);

    private final String label;
    /** 0 is no fixed limit. */
    final int bitsPerSecond;

    VideoLimit(String label, int megabitsPerSecond) {
        this.label = label;
        this.bitsPerSecond = megabitsPerSecond * 1_000_000;
    }

    @Override
    public String toString() {
        return label;
    }
}
