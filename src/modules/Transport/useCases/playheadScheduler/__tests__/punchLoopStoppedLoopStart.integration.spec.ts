import '../../../__tests__/punchLoopCapturePlacementHardware';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { executeAppAction } from '#/modules/Command/useCases';

import {
    fillPunchLoopCapturePorts,
    resetPunchLoopCapturePlacement,
    teardownPunchLoopCapturePlacement,
    hardware,
    TRACK_ID,
    advanceUntil,
    lane,
    recordedClips,
    expectProjectProjection,
} from '../../../__tests__/punchLoopCapturePlacementHarness';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadWrapCountRef } from '../../../stores/playheadWrapCountRef';
import { transportStore } from '../../../stores/transportStore';
import { recordingLifecycle } from '../../transportControls/recordingLifecycle';
import { startPlayback } from '../../transportControls/startPlayback';
import { stopPlayback } from '../../transportControls/stopPlayback';
import { toggleRecording } from '../../transportControls/toggleRecording';
import { schedulerSession } from '../schedulerSession';

beforeEach(fillPunchLoopCapturePorts);

describe('punch audio capture loop placement', () => {
    beforeEach(resetPunchLoopCapturePlacement);

    afterEach(teardownPunchLoopCapturePlacement);

    it.each([
        { label: 'without preparation advance', advanceSeconds: 0, expectedDepthSeconds: 0.2 },
        { label: 'with preparation advance', advanceSeconds: 0.25, expectedDepthSeconds: 0.45 },
    ])('aligns comped first loop pass recorded from stop $label', async ({ advanceSeconds, expectedDepthSeconds }) => {
        transportStore.set({ ...transportStore.value!, playheadPosition: 10 });
        const ready = Promise.withResolvers<void>();
        hardware.midiPreparationGate = ready.promise;
        toggleRecording();
        try {
            await vi.waitFor(() => expect(hardware.midiPreparationCalls).toBe(1), { interval: 1 });
            hardware.now += advanceSeconds;
            ready.resolve();
            await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
            await vi.waitFor(() => expect(playheadClockRef.audioTimeSeconds).toBeGreaterThan(50), { interval: 1 });
        } finally {
            ready.resolve();
            hardware.midiPreparationGate = null;
        }
        expect(playheadClockRef.beat).toBe(10);
        expect(playheadClockRef.audioTimeSeconds).toBeCloseTo(50 + advanceSeconds + 0.1, 10);
        await advanceUntil(() => playheadWrapCountRef.current >= 1 && playheadClockRef.beat >= 9);
        await stopPlayback();
        await vi.waitFor(() => expect(recordedClips()[0]?.audioBufferId).toBeTruthy(), { interval: 1 });
        await recordingLifecycle.waitForCommits();

        const passes = lane()
            .takes.filter((take) => take.sourceOffsetBeats !== undefined)
            .sort((left, right) => left.passDepthSeconds! - right.passDepthSeconds!);
        expect(passes).toHaveLength(2);
        const first = passes[0]!;
        const second = passes[1]!;
        expect(first.startBeat).toBe(10);
        expect(first.passAnchorSeconds).toBeCloseTo(expectedDepthSeconds, 10);
        expect(first.passDepthSeconds).toBeCloseTo(first.passAnchorSeconds!, 10);
        expect(first.passSourceEndSeconds).toBeCloseTo(second.passDepthSeconds!, 10);

        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(10, 11, 10, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        const uncompedSource = hardware.sourceStarts[0]!;
        const uncompedFrame = Math.round(uncompedSource.sourceSeconds * hardware.sampleRate);
        const uncompedSample = hardware.buffer!.getChannelData(0)[uncompedFrame];
        expect(uncompedSource.sourceSeconds).toBeCloseTo(expectedDepthSeconds, 10);

        await executeAppAction(
            {
                type: 'setCompRegion',
                payload: { trackId: TRACK_ID, takeId: first.id, startBeat: 10, endBeat: 12 },
            },
            { skipUndo: true }
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(10, 11, 10, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        const compedSource = hardware.sourceStarts[0]!;
        const compedFrame = Math.round(compedSource.sourceSeconds * hardware.sampleRate);
        expect(compedSource.sourceSeconds).toBeCloseTo(uncompedSource.sourceSeconds, 10);
        expect(hardware.buffer!.getChannelData(0)[compedFrame]).toBe(uncompedSample);
        expectProjectProjection();
    });
    it('aligns comped first loop pass punched in from stop inside the loop', async () => {
        transportStore.set({
            ...transportStore.value!,
            playheadPosition: 10,
            punchInEnabled: true,
            punchInBeat: 8,
            punchOutBeat: 13,
        });
        await startPlayback();
        await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
        expect(playheadClockRef.beat).toBe(10);
        expect(playheadClockRef.audioTimeSeconds).toBeCloseTo(50.1, 10);
        await advanceUntil(() => playheadWrapCountRef.current >= 1 && playheadClockRef.beat >= 9);
        await stopPlayback();
        await vi.waitFor(() => expect(recordedClips()[0]?.audioBufferId).toBeTruthy(), { interval: 1 });
        await recordingLifecycle.waitForCommits();

        const passes = lane()
            .takes.filter((take) => take.sourceOffsetBeats !== undefined)
            .sort((left, right) => left.passDepthSeconds! - right.passDepthSeconds!);
        expect(passes).toHaveLength(2);
        const first = passes[0]!;
        const second = passes[1]!;
        expect(first.startBeat).toBe(10);
        expect(first.passAnchorSeconds).toBeCloseTo(0.2, 10);
        expect(first.passDepthSeconds).toBeCloseTo(first.passAnchorSeconds!, 10);
        expect(first.passSourceEndSeconds).toBeCloseTo(second.passDepthSeconds!, 10);

        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(10, 11, 10, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        const uncompedSource = hardware.sourceStarts[0]!;
        const uncompedFrame = Math.round(uncompedSource.sourceSeconds * hardware.sampleRate);
        const uncompedSample = hardware.buffer!.getChannelData(0)[uncompedFrame];
        expect(uncompedSource.sourceSeconds).toBeCloseTo(0.2, 10);

        await executeAppAction(
            {
                type: 'setCompRegion',
                payload: { trackId: TRACK_ID, takeId: first.id, startBeat: 10, endBeat: 12 },
            },
            { skipUndo: true }
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(10, 11, 10, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        const compedSource = hardware.sourceStarts[0]!;
        const compedFrame = Math.round(compedSource.sourceSeconds * hardware.sampleRate);
        expect(compedSource.sourceSeconds).toBeCloseTo(uncompedSource.sourceSeconds, 10);
        expect(hardware.buffer!.getChannelData(0)[compedFrame]).toBe(uncompedSample);
        expectProjectProjection();
    });
    it('dates the first loop pass at loopStart when recording from stop before the loop', async () => {
        transportStore.set({ ...transportStore.value!, playheadPosition: 6 });
        toggleRecording();
        await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
        expect(playheadClockRef.beat).toBe(6);
        expect(playheadClockRef.audioTimeSeconds).toBeCloseTo(50.1, 10);
        await advanceUntil(() => playheadWrapCountRef.current >= 1 && playheadClockRef.beat >= 9);
        await stopPlayback();
        await vi.waitFor(() => expect(recordedClips()[0]?.audioBufferId).toBeTruthy(), { interval: 1 });
        await recordingLifecycle.waitForCommits();

        const passes = lane()
            .takes.filter((take) => take.sourceOffsetBeats !== undefined)
            .sort((left, right) => left.passDepthSeconds! - right.passDepthSeconds!);
        expect(passes).toHaveLength(2);
        const first = passes[0]!;
        const second = passes[1]!;
        expect(first.startBeat).toBe(8);
        expect(first.passAnchorSeconds).toBeCloseTo(1.2, 10);
        expect(first.passDepthSeconds).toBeCloseTo(first.passAnchorSeconds!, 10);
        expect(first.passSourceEndSeconds).toBeCloseTo(second.passDepthSeconds!, 10);
        expectProjectProjection();
    });
});
