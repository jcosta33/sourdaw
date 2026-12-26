import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { activeRecordingRef } from '#/modules/Arrangement/stores';

import { defaultTransportState, transportStore } from '../../../stores/transportStore';
import { hasActiveRecording } from '../hasActiveRecording';
import { recordingLifecycle } from '../recordingLifecycle';

describe('hasActiveRecording', () => {
    beforeEach(() => {
        transportStore.set({ ...defaultTransportState, isPlaying: false, isRecording: false });
        activeRecordingRef.current = [];
        activeRecordingRef.overdubTargets = [];
        recordingLifecycle.cancelPendingRecordingStart();
        recordingLifecycle.setCountInTimerId(null);
    });

    afterEach(() => {
        activeRecordingRef.current = [];
        activeRecordingRef.overdubTargets = [];
        recordingLifecycle.cancelPendingRecordingStart();
        recordingLifecycle.setCountInTimerId(null);
    });

    it('returns false when idle', () => {
        expect(hasActiveRecording()).toBe(false);
    });

    it('returns false during playback without recording', () => {
        transportStore.set({ ...defaultTransportState, isPlaying: true, isRecording: false });
        expect(hasActiveRecording()).toBe(false);
    });

    it('returns true when transport is recording', () => {
        transportStore.set({ ...defaultTransportState, isPlaying: true, isRecording: true });
        expect(hasActiveRecording()).toBe(true);
    });

    it('returns true when a recording start token is pending', () => {
        recordingLifecycle.beginPendingRecordingStart();
        expect(hasActiveRecording()).toBe(true);
    });

    it('returns true when a count-in timer is active', () => {
        const timerId = setTimeout(() => undefined, 60_000);
        try {
            recordingLifecycle.setCountInTimerId(timerId);
            expect(hasActiveRecording()).toBe(true);
        } finally {
            clearTimeout(timerId);
            recordingLifecycle.setCountInTimerId(null);
        }
    });

    it('returns true when provisional recording clips are open', () => {
        activeRecordingRef.current = ['rec-clip-1'];
        expect(hasActiveRecording()).toBe(true);
    });

    it('returns true when overdub targets are open', () => {
        activeRecordingRef.overdubTargets = [{ clipId: 'clip-1', trackId: 'track-1', incarnation: 'obj-1' }];
        expect(hasActiveRecording()).toBe(true);
    });

    it('returns false for an already-stopped closing recording flush', async () => {
        const flush = Promise.withResolvers<void>();
        recordingLifecycle.trackClosing(flush.promise);
        try {
            expect(recordingLifecycle.isClosingRecording()).toBe(true);
            expect(hasActiveRecording()).toBe(false);
        } finally {
            flush.resolve();
            await recordingLifecycle.waitForClosing();
        }
    });
});
