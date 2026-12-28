package com.lunatv.app;

import android.app.Activity;
import android.hardware.display.DisplayManager;
import android.os.Handler;
import android.view.Display;
import android.view.Window;
import android.view.WindowManager;

/** Switches the screen to a refresh rate that suits the stream. */
class ScreenModes {

    private final Activity activity;
    private final DisplayManager displayManager;
    private final DisplayManager.DisplayListener listener;

    /** Calls onChange on the handler's thread whenever the screen has changed. */
    ScreenModes(Activity activity, Runnable onChange, Handler handler) {
        this.activity = activity;
        displayManager = activity.getSystemService(DisplayManager.class);
        listener = new DisplayManager.DisplayListener() {
            @Override
            public void onDisplayAdded(int displayId) { }

            @Override
            public void onDisplayRemoved(int displayId) { }

            @Override
            public void onDisplayChanged(int displayId) {
                if (displayId == Display.DEFAULT_DISPLAY) onChange.run();
            }
        };
        displayManager.registerDisplayListener(listener, handler);
    }

    void destroy() {
        displayManager.unregisterDisplayListener(listener);
    }

    float getRefreshRate() {
        return getScreen().getRefreshRate();
    }

    /** Whether the screen can show each frame of such a stream equally long. */
    boolean canMatch(int framesPerSecond) {
        return findMode(framesPerSecond) != 0;
    }

    /** Switches to a mode that shows such a stream evenly, if there is one. UI thread only. */
    void match(int framesPerSecond) {
        setMode(findMode(framesPerSecond));
    }

    /** Leaves the choice to Android again. UI thread only. */
    void restore() {
        setMode(0);
    }

    static boolean isEvenOn(float refreshRate, int framesPerSecond) {
        float refreshesPerFrame = refreshRate / framesPerSecond;
        // 59.94 Hz is fine for 60 fps.
        return refreshesPerFrame > 0.99f
                && Math.abs(refreshesPerFrame - Math.round(refreshesPerFrame)) < 0.01f;
    }

    /** The mode that shows such a stream evenly, the current one if possible, or 0. */
    private int findMode(int framesPerSecond) {
        Display.Mode current = getScreen().getMode();
        if (isEvenOn(current.getRefreshRate(), framesPerSecond)) return current.getModeId();
        for (Display.Mode mode : getScreen().getSupportedModes()) {
            if (mode.getPhysicalWidth() == current.getPhysicalWidth()
                    && mode.getPhysicalHeight() == current.getPhysicalHeight()
                    && isEvenOn(mode.getRefreshRate(), framesPerSecond)) return mode.getModeId();
        }
        return 0;
    }

    private void setMode(int modeId) {
        Window window = activity.getWindow();
        WindowManager.LayoutParams attributes = window.getAttributes();
        attributes.preferredDisplayModeId = modeId;
        window.setAttributes(attributes);
    }

    private Display getScreen() {
        return displayManager.getDisplay(Display.DEFAULT_DISPLAY);
    }
}
