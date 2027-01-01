import '../../../__tests__/punchLoopCapturePlacementHardware';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { activeRecordingRef } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, redo, undo } from '#/modules/Command/useCases';

import {
    fillPunchLoopCapturePorts,
    resetPunchLoopCapturePlacement,
    teardownPunchLoopCapturePlacement,
    hardware,
    TRACK_ID,
    tick,
    advanceUntil,
    lane,
    recordedClips,
    expectProjectProjection,
} from '../../../__tests__/punchLoopCapturePlacementHarness';
import { secondsBetweenBeats } from '../../../models/TempoMap';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadPositionRef } from '../../../stores/playheadPositionRef';
import { playheadWrapCountRef } from '../../../stores/playheadWrapCountRef';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { transportStore } from '../../../stores/transportStore';
import { stopPlayback } from '../../transportControls/stopPlayback';
import { toggleRecording } from '../../transportControls/toggleRecording';
import { schedulerSession } from '../schedulerSession';
import { startPlayheadScheduler } from '../startPlayheadScheduler';

beforeEach(fillPunchLoopCapturePorts);

describe('punch audio capture loop placement', () => {
    beforeEach(resetPunchLoopCapturePlacement);

    afterEach(teardownPunchLoopCapturePlacement);

    it.each(['manual', 'punch'] as const)(
        '%s places pre-PCM tempo edits on the effective sounded traversal',
        async (route) => {
            hardware.now = 51;
            hardware.deferFirstFrame = true;
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
            playheadPositionRef.current = 11.8;
            playheadClockRef.beat = 11.8;
            playheadClockRef.audioTimeSeconds = 51;
            if (route === 'punch') {
                transportStore.set({ ...transportStore.value!, isPlaying: false });
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 11.8 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
                transportStore.set({ ...transportStore.value!, isPlaying: true });
                startPlayheadScheduler();
                await tick(0.01);
            } else {
                toggleRecording();
            }
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
            if (route === 'manual') {
                startPlayheadScheduler();
            }
            await advanceUntil(() => playheadWrapCountRef.current >= 1);
            const seam = schedulerSession.lastLoopSeamAudioTime!;
            hardware.zeroFrame = Math.round((seam + 0.05) * hardware.sampleRate);
            await tick(0.05);
            hardware.latencySeconds = 0.7;
            await advanceUntil(() => playheadWrapCountRef.current >= 2);
            hardware.now = schedulerSession.lastLoopSeamAudioTime! + 0.25;
            await stopPlayback();
            const clip = recordedClips()[0]!;
            const mediaOrigin =
                secondsBetweenBeats(tempoMapStore.value!.changes, 0, clip.startBeat, 60) - (clip.audioOffsetBeats ?? 0);
            expect(mediaOrigin).toBeCloseTo(route === 'manual' ? 6.05 : 11.95, 10);
            const fullPass = lane().takes.find((take) => take.startBeat === 8 && take.endBeat === 12)!;
            expect(fullPass).toBeDefined();
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: {
                        trackId: TRACK_ID,
                        takeId: fullPass.id,
                        startBeat: 8,
                        endBeat: 12,
                    },
                },
                { skipUndo: true }
            );
            const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (entry) => entry.regionStartBeat === 8
            )!;
            expect(selected.audioOffsetBeats).toBeCloseTo(0.05, 10);
            expect(
                hardware.buffer!.getChannelData(0)[Math.round(selected.audioOffsetBeats! * hardware.sampleRate)]
            ).toBe(2400);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();
            const takes = structuredClone(lane().takes);
            const clips = structuredClone(recordedClips());
            await undo();
            expect(recordedClips()).toEqual([]);
            expectProjectProjection();
            await redo();
            expect(lane().takes).toEqual(takes);
            expect(recordedClips()).toEqual(clips);
            expectProjectProjection();
        }
    );
    it('places first PCM after a rolling tempo edit before any loop seam', async () => {
        hardware.now = 51;
        hardware.deferFirstFrame = true;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        playheadPositionRef.current = 10;
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 51;
        startPlayheadScheduler();
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
        await tick();
        hardware.zeroFrame = Math.round(51.1 * hardware.sampleRate);
        await tick();
        hardware.now = 51.3;
        await stopPlayback();
        const clip = recordedClips()[0]!;
        expect(clip.startBeat - (clip.audioOffsetBeats ?? 0)).toBeCloseTo(10, 10);
        expect(hardware.buffer!.getChannelData(0)[0]).toBe(0);
        expect(hardware.buffer!.length).toBe(9600);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expectProjectProjection();
    });
    it('keeps a first PCM frame that precedes the first observed tempo edit in its sounded epoch', async () => {
        hardware.now = 51;
        hardware.deferFirstFrame = true;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        playheadPositionRef.current = 10;
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 51;
        startPlayheadScheduler();
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        hardware.zeroFrame = Math.round(51.05 * hardware.sampleRate);
        hardware.now = 51.06;
        await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
        await tick(0.0025);
        hardware.now = 51.3;
        await stopPlayback();
        const clip = recordedClips()[0]!;
        expect(clip.startBeat - (clip.audioOffsetBeats ?? 0)).toBeCloseTo(4.95, 10);
        expect(hardware.buffer!.getChannelData(0)[0]).toBe(0);
        expect(hardware.buffer!.length).toBe(12000);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expectProjectProjection();
    });
    it('replans an unsounded seam for a genuine base tempo edit with a value-equal map', async () => {
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
        startPlayheadScheduler();
        await tick(0.01);
        expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);
        await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
        tempoMapStore.set({ changes: [] });
        await tick(0.05);
        expect(schedulerSession.pendingSeam).toBeNull();
        expect(playheadWrapCountRef.current).toBe(0);
        await tick(0.04);
        expect(schedulerSession.pendingSeam?.seamAudioTime).toBeGreaterThan(51.13);
        expect(playheadWrapCountRef.current).toBe(0);
    });
    it('bounds a completed pass by its PCM when the incoming lap contains no captured frames', async () => {
        hardware.now = 51;
        hardware.deferFirstFrame = true;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        playheadPositionRef.current = 10;
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await advanceUntil(() => hardware.now >= 51.5625);
        hardware.zeroFrame = Math.round(51.6 * hardware.sampleRate);
        await advanceUntil(() => playheadWrapCountRef.current >= 1);
        hardware.captureEndSeconds = 52;
        hardware.now = 52.2;
        await stopPlayback();
        expect(hardware.buffer!.duration).toBeCloseTo(0.4, 10);
        const pass = lane().takes.find((take) => take.sourceOffsetBeats === 0)!;
        expect(pass.startBeat).toBeCloseTo(11, 10);
        expect(pass.endBeat).toBeCloseTo(11.8, 10);
        expect(pass.passSourceEndSeconds).toBeCloseTo(0.4, 10);
        expect(lane().takes.filter((take) => take.passDepthSeconds !== undefined)).toHaveLength(1);
        await executeAppAction(
            {
                type: 'setCompRegion',
                payload: {
                    trackId: TRACK_ID,
                    takeId: pass.id,
                    startBeat: 11,
                    endBeat: 12,
                },
            },
            { skipUndo: true }
        );
        const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
            (entry) => entry.regionStartBeat === 11
        )!;
        expect(selected.regionEndBeat).toBeCloseTo(11.8, 10);
        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(11, 11.8, 11, new Set(), new Set(), [], { ...transportStore.value!, isLooping: false });
        expect(hardware.sourceStarts[0]?.sourceSeconds).toBe(0);
        expect(hardware.sourceStarts[0]?.durationSeconds).toBeCloseTo(0.4, 10);
        const lastFrame =
            Math.round(((selected.audioOffsetBeats ?? 0) / 2 + (11.8 - 11) / 2) * hardware.sampleRate) - 1;
        expect(lastFrame).toBe(hardware.buffer!.length - 1);
        expect(hardware.buffer!.getChannelData(0)[lastFrame]).toBe(lastFrame);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expectProjectProjection();
        const takes = structuredClone(lane().takes);
        await undo();
        expect(recordedClips()).toEqual([]);
        expectProjectProjection();
        await redo();
        expect(lane().takes).toEqual(takes);
        expectProjectProjection();
    });
});
