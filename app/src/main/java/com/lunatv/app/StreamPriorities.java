package com.lunatv.app;

import android.os.Process;
import android.util.Log;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileReader;
import java.io.IOException;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/**
 * Lets the video stream go first on a busy box, while a game is on.
 *
 * WebView's network thread runs inside this app at normal priority, and has to
 * empty the socket about 3000 times a second. When it has to wait its turn, the
 * socket overflows and packets are lost. WebView's helper threads (storage,
 * caches) do nothing urgent during a game, so they give way.
 */
class StreamPriorities {

    private static final String TAG = "LunaTV";
    private static final String NETWORK_THREAD = "NetworkService";
    // The kernel cuts thread names off at 15 characters.
    private static final String HELPER_THREADS = "ThreadPoolForeg";
    // Helper threads come and go.
    private static final int REFRESH_SECONDS = 20;

    // Its thread owns the fields below.
    private final ScheduledExecutorService executor =
            new ScheduledThreadPoolExecutor(1, new ThreadPoolExecutor.DiscardPolicy());
    private final Map<Integer, Integer> originalPriorities = new HashMap<>();
    private ScheduledFuture<?> refresh;

    void start() {
        executor.execute(() -> {
            if (refresh != null) return;
            refresh = executor.scheduleWithFixedDelay(
                    this::apply, 0, REFRESH_SECONDS, TimeUnit.SECONDS);
        });
    }

    void stop() {
        executor.execute(this::restore);
    }

    void destroy() {
        stop();
        executor.shutdown();
    }

    private void apply() {
        File[] threads = new File("/proc/self/task").listFiles();
        if (threads == null) return;
        for (File thread : threads) {
            String name = readName(thread);
            if (name.equals(NETWORK_THREAD)) {
                setPriority(thread, Process.THREAD_PRIORITY_URGENT_DISPLAY);
            } else if (name.equals(HELPER_THREADS)) {
                setPriority(thread, Process.THREAD_PRIORITY_BACKGROUND);
            }
        }
    }

    private static String readName(File thread) {
        try (BufferedReader reader =
                     new BufferedReader(new FileReader(new File(thread, "comm")))) {
            String name = reader.readLine();
            return name != null ? name : "";
        } catch (IOException e) {
            return "";                            // it just ended
        }
    }

    private void setPriority(File thread, int priority) {
        int threadId = Integer.parseInt(thread.getName());
        try {
            int currentPriority = Process.getThreadPriority(threadId);
            if (currentPriority == priority) return;
            Process.setThreadPriority(threadId, priority);
            originalPriorities.put(threadId, currentPriority);
        } catch (IllegalArgumentException | SecurityException e) {
            Log.w(TAG, "Thread priority not changed", e);
        }
    }

    private void restore() {
        if (refresh == null) return;
        refresh.cancel(false);
        refresh = null;
        originalPriorities.forEach((threadId, priority) -> {
            try {
                Process.setThreadPriority(threadId, priority);
            } catch (IllegalArgumentException | SecurityException ignored) {
                // It ended during the game.
            }
        });
        originalPriorities.clear();
    }
}
