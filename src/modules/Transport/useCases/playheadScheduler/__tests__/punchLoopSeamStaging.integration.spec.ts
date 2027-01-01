import '../../../__tests__/punchLoopCapturePlacementHardware';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { activeRecordingRef, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, redo, undo } from '#/modules/Command/useCases';

import {
    fillPunchLoopCapturePorts,
    resetPunchLoopCapturePlacement,
    teardownPunchLoopCapturePlacement,
    hardware,
    TRACK_ID,
    tick,
    lane,
    recordedClips,
    expectProjectProjection,
    reloadSavedRecordingGeometryWithLiveHistory,
    type InputCapture,
} from '../../../__tests__/punchLoopCapturePlacementHarness';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadWrapCountRef } from '../../../stores/playheadWrapCountRef';
import { transportStore } from '../../../stores/transportStore';
import { recordingLifecycle } from '../../transportControls/recordingLifecycle';
import { startPlayback } from '../../transportControls/startPlayback';
import { stopPlayback } from '../../transportControls/stopPlayback';
import { toggleRecording } from '../../transportControls/toggleRecording';
import { schedulerSession } from '../schedulerSession';
import { startPlayheadScheduler } from '../startPlayheadScheduler';

beforeEach(fillPunchLoopCapturePorts);

describe('punch audio capture loop placement', () => {
    beforeEach(resetPunchLoopCapturePlacement);

    afterEach(teardownPunchLoopCapturePlacement);

    it('keeps initial seam staging stable while delayed admission chooses the captured pass clock', async () => {
        const ready = Promise.withResolvers<void>();
        hardware.admissionGate = ready.promise;
        transportStore.set({
            ...transportStore.value!,
            playheadPosition: 11.9,
            punchInEnabled: true,
            punchInBeat: 8,
            punchOutBeat: 13,
        });
        const onRoll = vi.fn<(contextSeconds: number, beat: number) => void>();
        const playback = startPlayback(onRoll);
        try {
            await vi.waitFor(() => expect(lane().takes).toHaveLength(2), { interval: 1 });
            const staged = takeLaneStore.value;
            const stagedIds = lane().takes.map((take) => take.id);
            expect(onRoll).not.toHaveBeenCalled();
            hardware.now = 52;
            ready.resolve();
            await playback;

            expect(onRoll).toHaveBeenCalledExactlyOnceWith(52.1, 11.9);
            expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(52.15, 12);
            expect(takeLaneStore.value).toBe(staged);
            expect(lane().takes.map((take) => take.id)).toEqual(stagedIds);

            hardware.now = 52.3;
            await stopPlayback();
            const completed = lane().takes.find((take) => take.id === stagedIds[1]);
            expect(completed).toBeDefined();
            expect(Math.round(completed!.passDepthSeconds! * 48000)).toBe(9600);
            expect(Math.round(completed!.passSourceEndSeconds! * 48000)).toBe(12000);
        } finally {
            ready.resolve();
            await playback;
        }
    });
    it('places delayed first PCM when Record joins playback and replays its saved geometry', async () => {
        hardware.now = 50.2;
        hardware.deferFirstFrame = true;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        startPlayheadScheduler();
        expect(playheadClockRef).toMatchObject({ beat: 10, audioTimeSeconds: 50.2 });
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
        expect(hardware.zeroFrame).toBe(0);
        expect(hardware.rollStarts).toBe(0);
        expect(hardware.latencySeconds).toBe(0.1);

        hardware.now = 50.4;
        hardware.zeroFrame = Math.round(hardware.now * hardware.sampleRate);
        await tick(0);
        hardware.now = 50.6;
        await stopPlayback();
        const clips = structuredClone(recordedClips());
        const takes = structuredClone(lane().takes);
        const clip = clips[0]!;
        expect(clip.startBeat).toBeCloseTo(10.2, 10);
        expect(clip.audioOffsetBeats ?? 0).toBe(0);
        // The short-clip carrier remains one beat; its source still ends at 10.6.
        expect(clip.endBeat).toBeCloseTo(11.2, 10);
        expect(clip.startBeat + hardware.buffer!.duration * 2).toBeCloseTo(10.6, 10);
        expect(hardware.zeroFrame).toBe(2419200);
        expect(hardware.buffer!.length).toBe(9600);
        expect(hardware.buffer!.getChannelData(0)[0]).toBe(0);
        expect(hardware.buffer!.getChannelData(0)[9599]).toBe(9599);
        expect(hardware.buffer!.getChannelData(0)[9600]).toBeUndefined();
        expect(audioBufferCache.get(clip.audioBufferId!)).toBe(hardware.buffer);
        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(clip.startBeat, clip.endBeat, clip.startBeat, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        expect(hardware.sourceStarts[0]!.sourceSeconds).toBe(0);
        expect(hardware.sourceStarts[0]!.durationSeconds).toBeCloseTo(0.2, 10);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expectProjectProjection();
        reloadSavedRecordingGeometryWithLiveHistory();
        expect(recordedClips()).toEqual(clips);
        expect(lane().takes).toEqual(takes);
        await undo();
        expect(recordedClips()).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expectProjectProjection();
        reloadSavedRecordingGeometryWithLiveHistory();
        await redo();
        expect(recordedClips()).toEqual(clips);
        expect(lane().takes).toEqual(takes);
        expect(audioBufferCache.get(clip.audioBufferId!)).toBe(hardware.buffer);
        expectProjectProjection();
    });
    it('retains the first input across a sounded seam while another armed input awaits admission', async () => {
        const secondTrackId = 'second-punch-audio';
        await executeAppAction(
            { type: 'addTrack', payload: { id: secondTrackId, kind: 'audio', name: 'Second input' } },
            { skipUndo: true }
        );
        await executeAppAction(
            { type: 'armTrack', payload: { trackId: secondTrackId, armed: true } },
            { skipUndo: true }
        );
        await executeAppAction(
            { type: 'setTrackInput', payload: { trackId: TRACK_ID, inputId: 'mic-first' } },
            { skipUndo: true }
        );
        await executeAppAction(
            { type: 'setTrackInput', payload: { trackId: secondTrackId, inputId: 'mic-second' } },
            { skipUndo: true }
        );
        let admitSecond!: () => void;
        const first: InputCapture = {
            inputId: 'mic-first',
            admissionGate: null,
            zeroFrame: 0,
            readerPublished: false,
            readerCalls: 0,
            terminal: null,
            buffer: null,
            pcmOffset: 0,
        };
        const second: InputCapture = {
            ...first,
            inputId: 'mic-second',
            admissionGate: new Promise<void>((resolve) => {
                admitSecond = resolve;
            }),
            pcmOffset: 100000,
        };
        hardware.inputs.set(TRACK_ID, first);
        hardware.inputs.set(secondTrackId, second);
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
        startPlayheadScheduler();
        toggleRecording();
        await vi.waitFor(() => expect(first.readerPublished).toBe(true), { interval: 1 });
        expect(hardware.starts).toBe(2);
        expect(second.readerPublished).toBe(false);
        expect(recordingLifecycle.hasPendingRecordingStart()).toBe(true);
        expect(activeRecordingRef.current).toEqual([]);
        await tick(0.01);
        expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);
        hardware.now = 51.05;
        first.zeroFrame = Math.round(hardware.now * hardware.sampleRate);
        await tick(0);
        await tick(0.075);
        expect(playheadWrapCountRef.current).toBe(1);
        expect(playheadClockRef.beat).toBeCloseTo(8.05, 10);
        expect(first.readerCalls).toBeGreaterThan(0);
        expect(second.readerPublished).toBe(false);
        expect(activeRecordingRef.current).toEqual([]);

        hardware.now = 51.2;
        second.zeroFrame = Math.round(hardware.now * hardware.sampleRate);
        admitSecond();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(2), { interval: 1 });
        expect(second.readerPublished).toBe(true);
        expect(first.zeroFrame).toBe(2450400);
        expect(second.zeroFrame).toBe(2457600);
        hardware.now = 51.4;
        await stopPlayback();
        const tracks = structuredClone(trackStore.value!.tracks);
        const lanes = structuredClone(takeLaneStore.value!.lanes);
        const firstClip = recordedClips()[0]!;
        const secondClip = tracks.find((track) => track.id === secondTrackId)!.clips[0]!;
        expect(firstClip.startBeat - (firstClip.audioOffsetBeats ?? 0)).toBeCloseTo(11.7, 10);
        expect(secondClip.startBeat - (secondClip.audioOffsetBeats ?? 0)).toBeCloseTo(8, 10);
        expect(firstClip.audioBufferId).not.toBe(secondClip.audioBufferId);
        expect(audioBufferCache.get(firstClip.audioBufferId!)).toBe(first.buffer);
        expect(audioBufferCache.get(secondClip.audioBufferId!)).toBe(second.buffer);
        expect(first.buffer!.length).toBe(16800);
        expect(first.buffer!.getChannelData(0)[0]).toBe(0);
        expect(first.buffer!.getChannelData(0)[16799]).toBe(16799);
        expect(first.buffer!.getChannelData(0)[16800]).toBeUndefined();
        expect(second.buffer!.length).toBe(9600);
        expect(second.buffer!.getChannelData(0)[0]).toBe(100000);
        expect(second.buffer!.getChannelData(0)[9599]).toBe(109599);
        expect(second.buffer!.getChannelData(0)[9600]).toBeUndefined();
        expect(undoHistoryStore.value?.past).toHaveLength(2);
        expectProjectProjection();
        reloadSavedRecordingGeometryWithLiveHistory();
        expect(trackStore.value!.tracks).toEqual(tracks);
        expect(takeLaneStore.value!.lanes).toEqual(lanes);
        await undo();
        expect(recordedClips()).toEqual([firstClip]);
        expectProjectProjection();
        await undo();
        expect(trackStore.value!.tracks.every((track) => track.clips.length === 0)).toBe(true);
        expect(takeLaneStore.value!.lanes).toEqual([]);
        expectProjectProjection();
        reloadSavedRecordingGeometryWithLiveHistory();
        await redo();
        expect(recordedClips()).toEqual([firstClip]);
        expectProjectProjection();
        await redo();
        expect(trackStore.value!.tracks).toEqual(tracks);
        expect(takeLaneStore.value!.lanes).toEqual(lanes);
        expect(audioBufferCache.get(firstClip.audioBufferId!)).toBe(first.buffer);
        expect(audioBufferCache.get(secondClip.audioBufferId!)).toBe(second.buffer);
        expectProjectProjection();
    });
});
