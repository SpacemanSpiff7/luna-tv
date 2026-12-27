package com.lunatv.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.util.ArrayList;
import java.util.List;

public class FramePacerTest {

    private final FramePacer pacer = new FramePacer();

    @Test
    public void keepsUpToThreeWaitingFrames() {
        assertEquals(0, pacer.countFramesToSkip(0));
        assertEquals(0, pacer.countFramesToSkip(3));
        assertEquals(2, pacer.countFramesToSkip(5));
    }

    @Test
    public void skipsFramesThatWaitedForASecond() {
        for (int refresh = 1; refresh < 60; refresh++) {
            assertEquals(0, pacer.countFramesToSkip(2));
        }
        assertEquals(1, pacer.countFramesToSkip(2));
        assertEquals(0, pacer.countFramesToSkip(2));
    }

    /** Plays a steady stream for ten seconds and returns the refreshes that showed a frame. */
    private List<Integer> play(int framesPerSecond, float refreshRate) {
        pacer.setRates(framesPerSecond, refreshRate);
        pacer.reset();
        List<Integer> shownAt = new ArrayList<>();
        int arrived = 0;
        int waiting = 0;
        for (int refresh = 0; refresh < refreshRate * 10; refresh++) {
            while (arrived <= refresh * framesPerSecond / refreshRate) {
                arrived++;
                waiting++;
            }
            waiting -= pacer.countFramesToSkip(waiting);
            if (pacer.isFrameDue(waiting)) {
                waiting--;
                shownAt.add(refresh);
            }
        }
        return shownAt;
    }

    @Test
    public void showsEveryFrameAtMatchingRates() {
        assertEquals(500, play(50, 50).size(), 2);
        assertEquals(600, play(60, 60).size(), 2);
        assertEquals(599, play(60, 59.94f).size(), 2);
        assertEquals(500, play(50, 60).size(), 5);
    }

    @Test
    public void showsEachFrameTwiceAsLongAtHalfTheRate() {
        List<Integer> shownAt = play(30, 60);
        assertEquals(300, shownAt.size(), 3);
        int unevenCount = 0;
        for (int i = 5; i < shownAt.size(); i++) {
            if (shownAt.get(i) - shownAt.get(i - 1) != 2) unevenCount++;
        }
        assertTrue("uneven: " + unevenCount, unevenCount <= 2);
    }

    @Test
    public void knowsWhichScreensSuitAStream() {
        assertTrue(ScreenModes.isEvenOn(59.94f, 60));
        assertTrue(ScreenModes.isEvenOn(50, 50));
        assertTrue(ScreenModes.isEvenOn(60, 30));
        assertFalse(ScreenModes.isEvenOn(60, 50));
        assertFalse(ScreenModes.isEvenOn(50, 60));
    }
}
