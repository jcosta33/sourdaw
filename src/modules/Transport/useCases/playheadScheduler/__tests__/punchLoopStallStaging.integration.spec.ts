import '../../../__tests__/punchLoopCapturePlacementHardware';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { activeRecordingRef } from '#/modules/Arrangement/stores';

import {
    fillPunchLoopCapturePorts,
    resetPunchLoopCapturePlacement,
    teardownPunchLoopCapturePlacement,
    hardware,
    tick,
    advanceUntil,
    lane,
    expectProjectProjection,
} from '../../../__tests__/punchLoopCapturePlacementHarness';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadPositionRef } from '../../../stores/playheadPositionRef';
import { playheadWrapCountRef } from '../../../stores/playheadWrapCountRef';
import { transportStore } from '../../../stores/transportStore';
import { stopActiveRecording } from '../../transportControls/stopActiveRecording';
import { toggleRecording } from '../../transportControls/toggleRecording';
import { schedulerSession } from '../schedulerSession';
import { startPlayheadScheduler } from '../startPlayheadScheduler';

beforeEach(fillPunchLoopCapturePorts);

describe('punch audio capture loop placement', () => {
    beforeEach(resetPunchLoopCapturePlacement);

    afterEach(teardownPunchLoopCapturePlacement);

    it('stages a take for every pass a main-thread stall played through', async () => {
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 8 });
        playheadPositionRef.current = 8;
        playheadClockRef.beat = 8;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await tick();
        expect(schedulerSession.pendingSeam).toBeNull();
        // Loop [8, 12) at 120 BPM is a two-second pass. No tick runs from
        // 51.0625 s to 56 s while the audio and the recorder keep going: the
        // seams at 53 s and 55 s both sound, and the roll stands 1 s into the
        // third pass.
        await tick(56 - hardware.now);
        expect(playheadWrapCountRef.current).toBe(2);
        expect(playheadClockRef.beat).toBeCloseTo(10, 10);
        const staged = lane().takes.filter((take) => take.sourceOffsetBeats !== undefined);
        expect(staged.map((take) => take.sourceOffsetBeats)).toEqual([0, 4]);
        await stopActiveRecording();
        // The capture's first sample is at 51 s less the 0.1 s input latency;
        // each pass's source window runs from its own entry to its own seam.
        const passTakes = lane().takes.filter((take) => take.sourceOffsetBeats !== undefined);
        const passWindows = passTakes.map(({ sourceOffsetBeats, passDepthSeconds, passSourceEndSeconds }) => ({
            sourceOffsetBeats,
            passDepthSeconds,
            passSourceEndSeconds,
        }));
        const placed = passWindows.sort(
            (left, right) => (left.sourceOffsetBeats ?? 0) - (right.sourceOffsetBeats ?? 0)
        );
        expect(placed).toEqual([
            {
                sourceOffsetBeats: 0,
                passDepthSeconds: expect.closeTo(0.1, 10),
                passSourceEndSeconds: expect.closeTo(2.1, 10),
            },
            {
                sourceOffsetBeats: 4,
                passDepthSeconds: expect.closeTo(2.1, 10),
                passSourceEndSeconds: expect.closeTo(4.1, 10),
            },
            {
                sourceOffsetBeats: 8,
                passDepthSeconds: expect.closeTo(4.1, 10),
                passSourceEndSeconds: expect.closeTo(5, 10),
            },
        ]);
        expectProjectProjection();
    });
    it('counts the planned seam a stall supersedes and stages each pass after it once', async () => {
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 8 });
        playheadPositionRef.current = 8;
        playheadClockRef.beat = 8;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await advanceUntil(() => schedulerSession.pendingSeam !== null);
        const plannedSeam = schedulerSession.pendingSeam!.seamAudioTime;
        expect(plannedSeam).toBeCloseTo(53, 10);
        expect(playheadWrapCountRef.current).toBe(0);
        // The tick right after the seam detection stalls: no tick runs until
        // 56 s, so the planned seam at 53 s and the next at 55 s both sound and
        // the roll stands 1 s into the third pass.
        await tick(56 - hardware.now);
        expect(playheadWrapCountRef.current).toBe(2);
        expect(playheadClockRef.beat).toBeCloseTo(10, 10);
        const staged = lane().takes.filter((take) => take.sourceOffsetBeats !== undefined);
        expect(staged.map((take) => take.sourceOffsetBeats)).toEqual([0, 4]);
        await stopActiveRecording();
        const passTakes = lane().takes.filter((take) => take.sourceOffsetBeats !== undefined);
        const passWindows = passTakes.map(({ sourceOffsetBeats, passDepthSeconds, passSourceEndSeconds }) => ({
            sourceOffsetBeats,
            passDepthSeconds,
            passSourceEndSeconds,
        }));
        const placed = passWindows.sort(
            (left, right) => (left.sourceOffsetBeats ?? 0) - (right.sourceOffsetBeats ?? 0)
        );
        expect(placed).toEqual([
            {
                sourceOffsetBeats: 0,
                passDepthSeconds: expect.closeTo(0.1, 10),
                passSourceEndSeconds: expect.closeTo(2.1, 10),
            },
            {
                sourceOffsetBeats: 4,
                passDepthSeconds: expect.closeTo(2.1, 10),
                passSourceEndSeconds: expect.closeTo(4.1, 10),
            },
            {
                sourceOffsetBeats: 8,
                passDepthSeconds: expect.closeTo(4.1, 10),
                passSourceEndSeconds: expect.closeTo(5, 10),
            },
        ]);
        expectProjectProjection();
    });
});
