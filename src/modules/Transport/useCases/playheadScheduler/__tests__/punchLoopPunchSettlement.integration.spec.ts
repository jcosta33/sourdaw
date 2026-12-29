import '../../../__tests__/punchLoopCapturePlacementHardware';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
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
    advanceUntil,
    lane,
    recordedClips,
    expectProjectProjection,
} from '../../../__tests__/punchLoopCapturePlacementHarness';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadPositionRef } from '../../../stores/playheadPositionRef';
import { playheadWrapCountRef } from '../../../stores/playheadWrapCountRef';
import { transportStore } from '../../../stores/transportStore';
import { recordingLifecycle } from '../../transportControls/recordingLifecycle';
import { stopPlayback } from '../../transportControls/stopPlayback';
import { disposePlayheadScheduler } from '../disposePlayheadScheduler';
import { schedulerSession } from '../schedulerSession';
import { startPlayheadScheduler } from '../startPlayheadScheduler';

beforeEach(fillPunchLoopCapturePorts);

describe('punch audio capture loop placement', () => {
    beforeEach(resetPunchLoopCapturePlacement);

    afterEach(teardownPunchLoopCapturePlacement);

    async function withHeldAutomaticPunch(
        run: (
            gate: PromiseWithResolvers<void>,
            waiting: Promise<{
                clips: ReturnType<typeof recordedClips>;
                takes: ReturnType<typeof lane>['takes'];
                buffer: AudioBuffer | null;
                cached: AudioBuffer | undefined;
                history: string[] | undefined;
            }>
        ) => Promise<void>
    ): Promise<void> {
        transportStore.set({
            ...transportStore.value!,
            isLooping: false,
            isPlaying: true,
            punchInEnabled: true,
            punchInBeat: 8,
            punchOutBeat: 9,
        });
        startPlayheadScheduler();
        await advanceUntil(() => hardware.starts === 1);
        const gate = Promise.withResolvers<void>();
        hardware.flushGate = gate.promise;
        let ticking: Promise<void> | undefined;
        try {
            for (let count = 0; count < 128; count++) {
                ticking = tick();
                await new Promise<void>((resolve) => setImmediate(resolve));
                if (hardware.flushes > 0) {
                    break;
                }
                await ticking;
            }
            expect(hardware.flushes).toBe(1);
            expect(hardware.finalizedAtFlush).toEqual({ active: [], endBeat: 9 });
            let closed = false;
            const waiting = recordingLifecycle.waitUntilRecordingClosed().then(() => {
                closed = true;
                const clips = structuredClone(recordedClips());
                return {
                    clips,
                    takes: structuredClone(lane().takes),
                    buffer: hardware.buffer,
                    cached: clips[0]?.audioBufferId ? audioBufferCache.get(clips[0].audioBufferId) : undefined,
                    history: undoHistoryStore.value?.past.map((entry) =>
                        entry.kind === 'action' ? entry.action.type : entry.kind
                    ),
                };
            });
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(hardware.buffer).toBeNull();
            expect(closed).toBe(false);
            await run(gate, waiting);
        } finally {
            gate.resolve();
            await ticking;
        }
    }

    it('keeps automatic punch closure pending through completed audio settlement', async () => {
        await withHeldAutomaticPunch(async (gate, waiting) => {
            gate.resolve();
            const atWake = await waiting;
            expect(atWake.clips).toHaveLength(1);
            expect(atWake.clips[0]!.endBeat).toBeCloseTo(9, 6);
            expect(atWake.takes).toHaveLength(1);
            expect(atWake.takes[0]!.clipId).toBe(atWake.clips[0]!.id);
            expect(atWake.buffer).not.toBeNull();
            expect(atWake.cached).toBe(atWake.buffer);
            expect(atWake.history).toEqual(['commitRecording']);
            expect(recordedClips()).toHaveLength(1);
            expect(recordedClips()[0]!.endBeat).toBeCloseTo(9, 6);
            expect(lane().takes).toHaveLength(1);
            expect(lane().takes[0]!.clipId).toBe(recordedClips()[0]!.id);
            expect(
                undoHistoryStore.value?.past.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
            ).toEqual(['commitRecording']);
            expect(transportStore.value?.isRecording).toBe(false);
            expect(recordingLifecycle.isClosingRecording()).toBe(false);
            expect(transportStore.value?.isPlaying).toBe(true);
        });
    });
    it('releases automatic punch closure after a rejected audio flush', async () => {
        await withHeldAutomaticPunch(async (gate, waiting) => {
            gate.reject(new Error('capture flush failed'));
            const atWake = await waiting;
            expect(atWake.buffer).toBeNull();
            expect(atWake.history).toHaveLength(0);
            expect(hardware.buffer).toBeNull();
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            expect(transportStore.value?.isRecording).toBe(false);
            expect(recordingLifecycle.isClosingRecording()).toBe(false);
            expect(transportStore.value?.isPlaying).toBe(true);
        });
    });
    it('does not let a retired punch close its successor after audio settlement', async () => {
        await withHeldAutomaticPunch(async (gate, waiting) => {
            disposePlayheadScheduler();
            transportStore.set({ ...transportStore.value!, playheadPosition: 8, isPlaying: true, isRecording: false });
            playheadPositionRef.current = 8;
            startPlayheadScheduler();
            await advanceUntil(() => hardware.starts === 2);
            const successorPunch = schedulerSession.automaticPunch;
            const successorWorker = schedulerSession.worker;
            expect(successorPunch).not.toBeNull();
            expect(schedulerSession.punchRecordingActive).toBe(true);
            gate.resolve();
            await waiting;
            expect(schedulerSession.automaticPunch).toBe(successorPunch);
            expect(schedulerSession.worker).toBe(successorWorker);
            expect(schedulerSession.punchRecordingActive).toBe(true);
            expect(transportStore.value?.isRecording).toBe(true);
            expect(recordingLifecycle.isClosingRecording()).toBe(false);
            expect(transportStore.value?.isPlaying).toBe(true);
        });
    });
    it('places automatic punch first media on its sounded traversal and retains completed-pass PCM', async () => {
        hardware.deferFirstFrame = true;
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        transportStore.set({ ...transportStore.value!, isPlaying: true });
        startPlayheadScheduler();
        await advanceUntil(() => hardware.starts === 1);
        await advanceUntil(() => playheadWrapCountRef.current >= 1);
        const firstFrameBeat = playheadClockRef.beat;
        const firstSeamContextSeconds = schedulerSession.lastLoopSeamAudioTime!;
        const firstWrapTakeIds = new Set(lane().takes.map((take) => take.id));
        hardware.zeroFrame = Math.round(hardware.now * hardware.sampleRate);
        await advanceUntil(() => playheadWrapCountRef.current >= 2);
        const secondSeamContextSeconds = schedulerSession.lastLoopSeamAudioTime!;
        hardware.now = secondSeamContextSeconds + 0.25;
        await stopPlayback();
        const clip = recordedClips()[0];
        expect(clip).toBeDefined();
        const capturedPass = lane().takes.find(
            (take) =>
                !firstWrapTakeIds.has(take.id) &&
                take.startBeat === 8 &&
                take.endBeat === 12 &&
                take.passDepthSeconds !== undefined
        );
        expect(capturedPass).toBeDefined();
        await executeAppAction(
            {
                type: 'setCompRegion',
                payload: { trackId: TRACK_ID, takeId: capturedPass!.id, startBeat: 8, endBeat: 12 },
            },
            { skipUndo: true }
        );
        const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find((take) => take.regionStartBeat === 8);
        expect(selected).toBeDefined();
        const sourceSeconds = ((selected!.audioOffsetBeats ?? 0) * 60) / 120;
        // Wrap staging names the dying pass, from the first sounded seam
        // to the second. The incoming partial lap is not a staged take.
        const expectedSourceSeconds = firstSeamContextSeconds - hardware.zeroFrame / hardware.sampleRate + 0.1;
        expect(firstFrameBeat).toBeCloseTo(8, 6);
        expect(secondSeamContextSeconds - firstSeamContextSeconds).toBeCloseTo(2, 10);
        // The seam at 51.1 s is heard after sample zero (100 ms latency), so the
        // first recorded frame belongs to the pass that was sounding: one loop earlier.
        expect(clip!.startBeat - (clip!.audioOffsetBeats ?? 0)).toBeCloseTo(firstFrameBeat - 0.2 + 4, 6);
        expect(capturedPass!.sourceOffsetBeats).toBe(2);
        expect(capturedPass!.passDepthSeconds).toBeCloseTo(expectedSourceSeconds, 6);
        expect(sourceSeconds).toBeCloseTo(expectedSourceSeconds, 6);
        const frame = Math.round(sourceSeconds * hardware.sampleRate);
        expect(hardware.buffer!.getChannelData(0)[frame]).toBe(Math.round(expectedSourceSeconds * hardware.sampleRate));
        expectProjectProjection();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        const committedClips = structuredClone(recordedClips());
        const committedTakes = structuredClone(lane().takes);
        await undo();
        expect(recordedClips()).toEqual([]);
        expectProjectProjection();
        await redo();
        expect(recordedClips()).toEqual(committedClips);
        expect(lane().takes).toEqual(committedTakes);
        expectProjectProjection();
    });
});
