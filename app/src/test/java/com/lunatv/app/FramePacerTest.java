package com.lunatv.app;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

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
}
