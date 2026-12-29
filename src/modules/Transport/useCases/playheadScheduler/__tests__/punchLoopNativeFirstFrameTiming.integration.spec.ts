import '../../../__tests__/punchLoopCapturePlacementHardware';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { activeRecordingRef } from '#/modules/Arrangement/stores';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { undoHistoryStore } from '#/modules/Command/stores';

import {
    fillPunchLoopCapturePorts,
    resetPunchLoopCapturePlacement,
    teardownPunchLoopCapturePlacement,
    hardware,
    tick,
    advanceUntil,
    lane,
    recordedClips,
    expectProjectProjection,
} from '../../../__tests__/punchLoopCapturePlacementHarness';
import { setGestureClockSource } from '../../../stores/gestureClockSource';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadPositionRef } from '../../../stores/playheadPositionRef';
import { transportStore } from '../../../stores/transportStore';
import { stopPlayback } from '../../transportControls/stopPlayback';
import { toggleRecording } from '../../transportControls/toggleRecording';
import { schedulerSession } from '../schedulerSession';
import { startPlayheadScheduler } from '../startPlayheadScheduler';

beforeEach(fillPunchLoopCapturePorts);

describe('punch audio capture loop placement', () => {
    beforeEach(resetPunchLoopCapturePlacement);

    afterEach(teardownPunchLoopCapturePlacement);

    it.each([51.99, 52.02])(
        'retains first PCM at %s on the native terminal seam epoch before the next tick',
        async (firstFrame) => {
            hardware.latencySeconds = 0;
            hardware.now = 51;
            hardware.deferFirstFrame = true;
            hardware.tornFirstFrame = true;
            hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
            setGestureClockSource({
                getAudioTimeSeconds: () => hardware.now,
                readNativeCursorBeats: () => hardware.nativeCursorBeat?.(hardware.now) ?? null,
            });
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
            playheadPositionRef.current = 9.8;
            playheadClockRef.beat = 9.8;
            playheadClockRef.audioTimeSeconds = 51;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            startPlayheadScheduler();
            await advanceUntil(() => hardware.now >= 51.9375);
            expect(playheadClockRef.beat).toBeCloseTo(11.675, 10);
            hardware.zeroFrame = Math.round(firstFrame * hardware.sampleRate);
            hardware.now = 52.05;
            await stopPlayback();
            const clip = recordedClips()[0]!;
            const mediaBeat = clip.startBeat - (clip.audioOffsetBeats ?? 0);
            expect(mediaBeat).toBeCloseTo(firstFrame < 52 ? 11.98 : 8.04, 10);
            const placed = lane().takes.filter((take) => take.passDepthSeconds !== undefined);
            expect(placed).toHaveLength(firstFrame < 52 ? 2 : 1);
            const incoming = placed.find((take) => take.startBeat < 9)!;
            expect(incoming.startBeat).toBeCloseTo(firstFrame < 52 ? 8 : 8.04, 10);
            expect(incoming.endBeat).toBeCloseTo(8.1, 10);
            expect(incoming.passDepthSeconds).toBeCloseTo(Math.max(0, 52 - firstFrame), 10);
            expect(incoming.passSourceEndSeconds).toBeCloseTo(52.05 - firstFrame, 10);
            const sourceFrame = Math.round(incoming.passDepthSeconds! * hardware.sampleRate);
            expect(hardware.buffer!.getChannelData(0)[sourceFrame]).toBe(sourceFrame);
            expect(hardware.buffer!.length).toBe(Math.round((52.05 - firstFrame) * hardware.sampleRate));
            expectProjectProjection();
        }
    );
    it('keeps pending native admission on a sounded first-frame epoch before its clip opens', async () => {
        hardware.latencySeconds = 0;
        hardware.now = 51;
        hardware.deferFirstFrame = true;
        let admit!: () => void;
        hardware.admissionGate = new Promise<void>((resolve) => {
            admit = resolve;
        });
        hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
        setGestureClockSource({
            getAudioTimeSeconds: () => hardware.now,
            readNativeCursorBeats: () => hardware.nativeCursorBeat?.(hardware.now) ?? null,
        });
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
        playheadPositionRef.current = 9.8;
        playheadClockRef.beat = 9.8;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(hardware.starts).toBe(1));
        expect(activeRecordingRef.current).toEqual([]);
        startPlayheadScheduler();
        await advanceUntil(() => hardware.now >= 52.0625);
        hardware.zeroFrame = Math.round(52.02 * hardware.sampleRate);
        admit();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        hardware.now = 52.15;
        await stopPlayback();
        const clip = recordedClips()[0]!;
        expect(clip.startBeat - (clip.audioOffsetBeats ?? 0)).toBeCloseTo(8.04, 10);
        // An ordinary, unstaged clip retains the existing one-beat editable
        // handle. Playback still ends at its finite captured PCM availability.
        expect(clip.endBeat).toBeCloseTo(9.04, 10);
        expect(hardware.buffer!.length).toBe(6240);
        expect(hardware.buffer!.getChannelData(0)[6239]).toBe(6239);
        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(clip.startBeat, clip.endBeat, clip.startBeat, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        expect(hardware.sourceStarts[0]!.sourceSeconds).toBeCloseTo(0, 10);
        expect(hardware.sourceStarts[0]!.durationSeconds).toBeCloseTo(0.13, 10);
        expectProjectProjection();
    });
    it('joins native playback on its audible clock without moving the producer first frame', async () => {
        hardware.now = 51;
        hardware.nativeCursorBeat = () => 10;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
        playheadPositionRef.current = 9.8;
        playheadClockRef.beat = 9.8;
        playheadClockRef.audioTimeSeconds = 51;
        const producerStartsAtNativeRead: number[] = [];
        const nativeCursor = vi.fn(() => {
            producerStartsAtNativeRead.push(hardware.starts);
            return 10;
        });
        const audioTime = vi.fn(() => hardware.now);
        setGestureClockSource({ getAudioTimeSeconds: audioTime, readNativeCursorBeats: nativeCursor });

        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        expect(hardware.starts).toBe(1);
        expect(hardware.zeroFrame).toBe(2448000);
        expect(hardware.correlation).toEqual({ beat: 9.8, contextSeconds: 51 });
        expect(producerStartsAtNativeRead).toEqual([]);
        expect(nativeCursor).not.toHaveBeenCalled();
        expect(audioTime).not.toHaveBeenCalled();

        hardware.now = 51.5;
        await stopPlayback();

        const [clip] = recordedClips();
        expect(clip?.startBeat).toBeCloseTo(9.8, 10);
        expect(clip?.endBeat).toBeCloseTo(10.8, 10);
        expect(clip?.audioOffsetBeats ?? 0).toBe(0);
        expect(hardware.zeroFrame).toBe(2448000);
        expect(hardware.buffer?.duration).toBe(0.5);
        expect(hardware.buffer?.length).toBe(24000);
        expect(hardware.buffer?.getChannelData(0)[0]).toBe(0);
        expect(hardware.buffer?.getChannelData(0)[23999]).toBe(23999);
        expect(audioBufferCache.get(clip!.audioBufferId!)).toBe(hardware.buffer);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expectProjectProjection();
    });
    it('places first PCM after native roll at its actual sample-zero time', async () => {
        transportStore.set({ ...transportStore.value!, playheadPosition: 10 });
        hardware.nativeHold = true;
        let releaseRoll!: () => void;
        hardware.rollGate = new Promise<void>((resolve) => {
            releaseRoll = resolve;
        });
        toggleRecording();
        await vi.waitFor(() => expect(hardware.rollStarts).toBe(1), { interval: 1 });
        hardware.now = 50.2;
        releaseRoll();
        await vi.waitFor(() => expect(schedulerSession.worker).not.toBeNull(), { interval: 1 });
        expect(playheadClockRef.beat).toBe(10);
        expect(playheadClockRef.audioTimeSeconds).toBeCloseTo(50.3, 10);

        // startAudioRecording can resolve before worker readiness. Model the
        // worklet's first nonempty block 200 ms after the transport rolls.
        hardware.zeroFrame = Math.round(50.5 * hardware.sampleRate);
        hardware.now = 50.7;
        await stopPlayback();
        const [clip] = recordedClips();
        expect(hardware.buffer?.duration).toBeCloseTo(0.2, 10);
        expect(clip?.startBeat).toBeCloseTo(10.2, 10);
        // #4994 retains a one-beat carrier; its PCM still ends at beat 10.6.
        expect(clip?.endBeat).toBeCloseTo(11.2, 10);
        expect(clip!.startBeat + hardware.buffer!.duration * 2).toBeCloseTo(10.6, 10);
        expect(hardware.buffer!.length).toBe(9600);
        expect(hardware.buffer!.getChannelData(0)[9599]).toBe(9599);
        expect(hardware.buffer!.getChannelData(0)[9600]).toBeUndefined();
        expectProjectProjection();
    });
    it.each([0, 0.1])(
        'keeps pre-loop PCM with frozen latency %s when first native date follows the first wrap',
        async (latency) => {
            hardware.now = 50;
            hardware.latencySeconds = latency;
            hardware.nativeTimingUnavailable = true;
            hardware.hideFirstFrame = true;
            hardware.nativeCursorBeat = (now) => (now < 52.5 ? 7 + (now - 50) * 2 : 8 + (((now - 52.5) * 2) % 4));
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 7 });
            playheadClockRef.beat = 7;
            playheadClockRef.audioTimeSeconds = 50;
            playheadPositionRef.current = 7;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            const originalClipId = activeRecordingRef.current[0]!;
            const originalTakeId = lane().takes[0]!.id;
            hardware.latencySeconds = 0.7;
            startPlayheadScheduler();
            await advanceUntil(() => hardware.now >= 52.75);
            hardware.nativeTimingUnavailable = false;
            await tick();
            hardware.now = 53;
            await stopPlayback();
            const clip = recordedClips()[0];
            expect(hardware.zeroFrame).toBe(2400000);
            const firstFrame = 12000 + Math.round(latency * 48000);
            const lastFrame = 17999 + Math.round(latency * 48000);
            expect(hardware.buffer!.getChannelData(0)[firstFrame]).toBe(firstFrame);
            expect(hardware.buffer!.getChannelData(0)[lastFrame]).toBe(lastFrame);
            const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
                '../../scheduling/scheduleAudioClips'
            );
            hardware.sourceStarts = [];
            scheduleAudioClips(7.5, 7.75, 7.5, new Set(), new Set(), [], {
                ...transportStore.value!,
                isLooping: false,
            });
            expect(hardware.sourceStarts).toHaveLength(1);
            const source = hardware.sourceStarts[0]!;
            expect(Math.round(source.sourceSeconds * 48000)).toBe(firstFrame);
            // A scheduling window admits the whole remaining source, rather than
            // stopping it at the look-ahead end. Read the requested audible span.
            const requestedSeconds = (7.75 - 7.5) / 2;
            expect(source.durationSeconds).toBeGreaterThanOrEqual(requestedSeconds);
            expect(Math.round((source.sourceSeconds + requestedSeconds) * 48000) - 1).toBe(lastFrame);
            expect(
                hardware.buffer!.getChannelData(0)[Math.round((source.sourceSeconds + requestedSeconds) * 48000) - 1]
            ).toBe(lastFrame);
            expect(clip!.id).toBe(originalClipId);
            expect(clip!.startBeat).toBeCloseTo(7 - latency * 2, 10);
            expect(clip!.audioOffsetBeats ?? 0).toBe(0);
            expect(lane().takes).toHaveLength(2);
            expect(lane().takes.map((take) => take.id)).toContain(originalTakeId);
            expect(new Set(lane().takes.map((take) => take.id)).size).toBe(2);
            const passes = [...lane().takes].sort((left, right) => left.passDepthSeconds! - right.passDepthSeconds!);
            expect(passes[0]!.passDepthSeconds).toBeCloseTo(0.5 + latency, 10);
            expect(passes[0]!.passSourceEndSeconds).toBeCloseTo(2.5 + latency, 10);
            expect(passes[1]!.id).toBe(originalTakeId);
            expect(passes[1]!.passDepthSeconds).toBeCloseTo(2.5 + latency, 10);
            expect(passes[1]!.passSourceEndSeconds).toBeCloseTo(3, 10);
            expectProjectProjection();
        }
    );
});
