import '../../../__tests__/punchLoopCapturePlacementHardware';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { activeRecordingRef, takeLaneStore } from '#/modules/Arrangement/stores';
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
import { executePlayheadSeek } from '../../transportControls/executePlayheadSeek';
import { pausePlayback } from '../../transportControls/pausePlayback';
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

    it('keeps the actual first pass clock across permission and native roll tempo edits', async () => {
        transportStore.set({ ...transportStore.value!, playheadPosition: 10 });
        hardware.nativeHold = true;
        hardware.rollContinuationAdvance = 0.025;
        let admit!: () => void;
        let roll!: () => void;
        hardware.admissionGate = new Promise<void>((resolve) => {
            admit = resolve;
        });
        hardware.rollGate = new Promise<void>((resolve) => {
            roll = resolve;
        });
        toggleRecording();
        await vi.waitFor(() => expect(hardware.starts).toBe(1));
        expect(activeRecordingRef.current).toEqual([]);
        await executeAppAction({ type: 'setTempo', payload: { bpm: 90 } }, { skipUndo: true });
        hardware.now = 50.25;
        admit();
        await vi.waitFor(() => expect(hardware.rollStarts).toBe(1), { interval: 1 });
        expect(activeRecordingRef.current).toHaveLength(1);
        await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
        hardware.now = 50.5;
        roll();
        await vi.waitFor(() => expect(schedulerSession.worker).not.toBeNull(), { interval: 1 });
        expect(playheadClockRef).toMatchObject({ beat: 10, audioTimeSeconds: 50.6 });
        await vi.waitFor(() => expect(hardware.now).toBe(50.525), { interval: 1 });
        await advanceUntil(
            () => playheadWrapCountRef.current >= 2 && lane().takes.some((take) => take.sourceOffsetBeats === 2)
        );
        await stopPlayback();
        const second = lane().takes.find((take) => take.sourceOffsetBeats === 2)!;
        expect(second.passDepthSeconds).toBeCloseTo(2.45, 10);
        const [capturedClip] = recordedClips();
        const mediaOrigin = capturedClip!.startBeat - (capturedClip!.audioOffsetBeats ?? 0);
        expect(mediaOrigin).toBeCloseTo(9.55, 10);
        expect(lane().takes.find((take) => take.sourceOffsetBeats === 0)!.passDepthSeconds).toBeCloseTo(0.45, 10);
        await executeAppAction(
            { type: 'setCompRegion', payload: { trackId: TRACK_ID, takeId: second.id, startBeat: 8, endBeat: 12 } },
            { skipUndo: true }
        );
        const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find((clip) => clip.regionStartBeat === 8)!;
        expect(selected.audioOffsetBeats).toBeCloseTo(2.45, 10);
        const frame = Math.round(selected.audioOffsetBeats! * hardware.sampleRate);
        expect(frame).toBe(117600);
        expect(hardware.buffer!.getChannelData(0)[frame]).toBe(117600);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expectProjectProjection();
        const takes = structuredClone(lane().takes);
        await undo();
        expect(recordedClips()).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expectProjectProjection();
        await redo();
        expect(lane().takes).toEqual(takes);
        expectProjectProjection();
    });
    it('keeps a sub-cap stopped capture on its physical stop clock while a successor roll stays live', async () => {
        transportStore.set({ ...transportStore.value!, playheadPosition: 8 });
        hardware.nativeHold = true;
        hardware.rollContinuationAdvance = 0.001;
        let releaseOldRoll!: () => void;
        let releaseFlush!: () => void;
        hardware.rollGate = new Promise<void>((resolve) => {
            releaseOldRoll = resolve;
        });
        hardware.flushGate = new Promise<void>((resolve) => {
            releaseFlush = resolve;
        });

        let successorWorker: typeof schedulerSession.worker = null;
        try {
            toggleRecording();
            await vi.waitFor(() => expect(hardware.rollStarts).toBe(1), { interval: 1 });
            const oldHoldGeneration = schedulerSession.generation;

            hardware.now = 50.2;
            const stopped = stopPlayback();
            const stoppedGeneration = schedulerSession.generation;
            expect(stoppedGeneration).toBeGreaterThan(oldHoldGeneration);
            expect(hardware.flushes).toBe(1);

            hardware.rollGate = null;
            hardware.now = 50.22;
            await startPlayback();
            const successorGeneration = schedulerSession.generation;
            successorWorker = schedulerSession.worker;
            expect(successorGeneration).toBeGreaterThan(stoppedGeneration);
            expect(successorWorker).not.toBeNull();
            expect(playheadClockRef.beat).toBe(8);
            expect(playheadClockRef.audioTimeSeconds).toBeCloseTo(50.32, 10);

            releaseOldRoll();
            await vi.waitFor(() => expect(hardware.now).toBeCloseTo(50.222, 10), { interval: 1 });
            expect(schedulerSession.generation).toBe(successorGeneration);
            expect(schedulerSession.worker).toBe(successorWorker);
            expect(transportStore.value?.isPlaying).toBe(true);
            expect(playheadClockRef.beat).toBe(8);
            expect(playheadClockRef.audioTimeSeconds).toBeCloseTo(50.32, 10);

            releaseFlush();
            await stopped;
        } finally {
            releaseOldRoll();
            releaseFlush();
        }

        const [capturedClip] = recordedClips();
        expect(capturedClip?.startBeat).toBeCloseTo(7.4, 10);
        expect(capturedClip?.endBeat).toBeCloseTo(8.4, 10);
        expect({
            terminalBufferDuration: hardware.buffer?.duration,
            historyActions: undoHistoryStore.value?.past.map((entry) =>
                entry.kind === 'action' ? entry.action.type : entry.kind
            ),
            successorStillPlaying: transportStore.value?.isPlaying,
            successorWorkerStillOwned: schedulerSession.worker === successorWorker,
        }).toEqual({
            terminalBufferDuration: 0.2,
            historyActions: ['commitRecording'],
            successorStillPlaying: true,
            successorWorkerStillOwned: true,
        });
    });
    it.each(['stop', 'pause', 'seek', 'record'] as const)(
        '%s freezes its physical ending while both the old roll and terminal remain held',
        async (ending) => {
            hardware.nativeHold = true;
            hardware.rollContinuationAdvance = 0.001;
            let releaseRoll!: () => void;
            let releaseFlush!: () => void;
            hardware.rollGate = new Promise<void>((resolve) => {
                releaseRoll = resolve;
            });
            hardware.flushGate = new Promise<void>((resolve) => {
                releaseFlush = resolve;
            });
            toggleRecording();
            await vi.waitFor(() => expect(hardware.rollStarts).toBe(1), { interval: 1 });
            hardware.now = 50.2;
            let endingPromise: Promise<void | boolean> = Promise.resolve();
            if (ending === 'stop') {
                endingPromise = stopPlayback();
            } else if (ending === 'pause') {
                pausePlayback();
            } else if (ending === 'seek') {
                endingPromise = executePlayheadSeek(16);
            } else {
                toggleRecording();
            }
            expect(hardware.flushes).toBe(1);
            hardware.now = 50.23;
            releaseRoll();
            await vi.waitFor(() => expect(hardware.now).toBeGreaterThan(50.23), { interval: 1 });
            hardware.now = 51;
            releaseFlush();
            await endingPromise;
            await vi.waitFor(() => expect(recordedClips()[0]?.audioBufferId).toBeTruthy(), { interval: 1 });
            await recordingLifecycle.waitForCommits();
            const committed = recordedClips()[0]!;
            expect(hardware.buffer?.duration).toBe(0.2);
            expect(committed.startBeat).toBeCloseTo(7.4, 10);
            expect(committed.endBeat).toBeCloseTo(8.4, 10);
            expectProjectProjection();
        }
    );
    it('retains a two-second stopped capture when hold-cap processing is stalled until a successor rolls', async () => {
        const realSetTimeout = globalThis.setTimeout;
        let releaseCap: (() => void) | undefined;
        const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((handler, delay, ...args) => {
            if (delay === 250 && typeof handler === 'function') {
                releaseCap = () => handler(...args);
                return realSetTimeout(() => {}, 30000);
            }
            return realSetTimeout(handler, delay, ...args);
        });
        try {
            transportStore.set({ ...transportStore.value!, playheadPosition: 10 });
            hardware.nativeHold = true;
            hardware.rollGate = new Promise<void>(() => {});
            let releaseFlush!: () => void;
            hardware.flushGate = new Promise<void>((resolve) => {
                releaseFlush = resolve;
            });
            toggleRecording();
            await vi.waitFor(() => expect(releaseCap).toBeTypeOf('function'), { interval: 1 });
            hardware.now = 52;
            const stopped = stopPlayback();
            hardware.nativeHold = false;
            hardware.now = 70;
            await startPlayback();
            const successorWorker = schedulerSession.worker;
            const successorGeneration = schedulerSession.generation;
            hardware.rollContinuationAdvance = 0.001;
            releaseCap!();
            await vi.waitFor(() => expect(hardware.now).toBeCloseTo(70.001, 10), { interval: 1 });
            releaseFlush();
            await stopped;
            expect(hardware.buffer?.duration).toBe(2);
            expect(recordedClips()[0]?.startBeat).toBeCloseTo(5.8, 10);
            expect(recordedClips()[0]?.endBeat).toBeCloseTo(9.8, 10);
            expect(transportStore.value?.isPlaying).toBe(true);
            expect(schedulerSession.worker).toBe(successorWorker);
            expect(schedulerSession.generation).toBe(successorGeneration);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();
        } finally {
            timeoutSpy.mockRestore();
        }
    });
    it('commits the sub-cap stopped capture at its stop clock when its terminal lands first', async () => {
        transportStore.set({ ...transportStore.value!, playheadPosition: 8 });
        hardware.nativeHold = true;
        hardware.rollContinuationAdvance = 0.001;
        let releaseOldRoll!: () => void;
        let releaseFlush!: () => void;
        hardware.rollGate = new Promise<void>((resolve) => {
            releaseOldRoll = resolve;
        });
        hardware.flushGate = new Promise<void>((resolve) => {
            releaseFlush = resolve;
        });

        toggleRecording();
        await vi.waitFor(() => expect(hardware.rollStarts).toBe(1), { interval: 1 });
        hardware.now = 50.2;
        const stopped = stopPlayback();
        releaseFlush();
        await stopped;

        const [capturedClip] = recordedClips();
        expect(hardware.buffer?.duration).toBe(0.2);
        expect(capturedClip?.startBeat).toBeCloseTo(7.4, 10);
        expect(capturedClip?.endBeat).toBeCloseTo(8.4, 10);
        expect(
            undoHistoryStore.value?.past.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
        ).toEqual(['commitRecording']);

        releaseOldRoll();
        await vi.waitFor(() => expect(hardware.now).toBeCloseTo(50.201, 10), { interval: 1 });
    });
    it.each(['punch', 'manual'] as const)(
        '%s keeps captured pass time when tempo changes during the Stop flush',
        async (route) => {
            const startManualRecordingAndWait = async (): Promise<void> => {
                toggleRecording();
                await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            };
            if (route === 'punch') {
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
                transportStore.set({ ...transportStore.value!, isPlaying: true });
                startPlayheadScheduler();
                await advanceUntil(() => hardware.starts === 1);
            } else {
                hardware.now = 51;
                transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
                playheadPositionRef.current = 10;
                playheadClockRef.beat = 10;
                playheadClockRef.audioTimeSeconds = 51;
                await startManualRecordingAndWait();
                startPlayheadScheduler();
            }
            await advanceUntil(
                () => playheadWrapCountRef.current >= 2 && lane().takes.some((take) => take.sourceOffsetBeats === 2)
            );
            await advanceUntil(() => playheadPositionRef.current >= 11);
            expect(hardware.correlation).toEqual({ beat: 10, contextSeconds: 51 });
            let release!: () => void;
            hardware.flushGate = new Promise<void>((resolve) => {
                release = resolve;
            });
            let stopSettled = false;
            const stopped = stopPlayback().then(() => {
                stopSettled = true;
                return undefined;
            });
            expect(hardware.flushes).toBe(1);
            expect(activeRecordingRef.current).toEqual([]);
            expect(playheadClockRef).toMatchObject({ beat: 0, audioTimeSeconds: 0 });
            expect(stopSettled).toBe(false);
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            // A later map and hardware clock cannot rewrite the already captured
            // correlation. The current map still owns placement of the final clip.
            await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
            hardware.now = 105;
            hardware.latencySeconds = 0.7;
            release();
            await stopped;
            flushAutomergeStorageWrites();
            expect(stopSettled).toBe(true);
            const [clip] = recordedClips();
            if (!clip) {
                throw new Error('Stop lost the punched capture');
            }
            expect(clip.startBeat).toBe(route === 'punch' ? 8 : 4.9);
            const origin =
                secondsBetweenBeats(tempoMapStore.value!.changes, 0, clip.startBeat, 60) -
                ((clip.audioOffsetBeats ?? 0) * 60) / 60;
            expect(origin).toBeCloseTo(4.9, 10);
            expect(audioBufferCache.get(clip.audioBufferId!)).toBe(hardware.buffer);
            const second = lane().takes.find((take) => take.sourceOffsetBeats === 2);
            expect(second).toBeDefined();
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: { trackId: TRACK_ID, takeId: second!.id, startBeat: 8, endBeat: 12 },
                },
                { skipUndo: true }
            );
            const selectedPass = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (fragment) => fragment.regionStartBeat === 8
            );
            expect(selectedPass).toBeDefined();
            const selectedSourceSeconds = ((selectedPass!.audioOffsetBeats ?? 0) * 60) / 60;
            expect(second!.passDepthSeconds).toBeCloseTo(1.1, 10);
            expect(second!.passAnchorSeconds).toBeCloseTo(3.1, 10);
            expect(selectedSourceSeconds).toBeCloseTo(1.1, 10);
            const frame = Math.round(selectedSourceSeconds * hardware.sampleRate);
            expect(frame).toBe(52800);
            expect(hardware.buffer!.getChannelData(0)[frame]).toBe(52800);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();
            const committedClip = structuredClone(clip);
            const committedTakes = structuredClone(lane().takes);
            await undo();
            flushAutomergeStorageWrites();
            expect(recordedClips()).toEqual([]);
            expect(takeLaneStore.value?.lanes).toEqual([]);
            expectProjectProjection();
            await redo();
            flushAutomergeStorageWrites();
            expect(recordedClips()).toEqual([committedClip]);
            expect(lane().takes).toEqual(committedTakes);
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: { trackId: TRACK_ID, takeId: second!.id, startBeat: 8, endBeat: 12 },
                },
                { skipUndo: true }
            );
            const replayed = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (fragment) => fragment.regionStartBeat === 8
            );
            expect(replayed!.audioOffsetBeats).toBeCloseTo(1.1, 10);
            expect(replayed!.audioBufferId).toBe(selectedPass!.audioBufferId);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();
        }
    );
    it('retains the owned browser out through an adopted mid-take tempo epoch', async () => {
        hardware.latencySeconds = 0;
        await executeAppAction({ type: 'setLoopRegion', payload: { startBeat: 8, endBeat: 16 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        transportStore.set({ ...transportStore.value!, isPlaying: true });
        startPlayheadScheduler();
        await advanceUntil(() => hardware.starts === 1);
        const original = schedulerSession.automaticPunch?.read();
        if (original?.status !== 'bounded') {
            throw new Error('Missing original browser punch ending');
        }
        await advanceUntil(() => hardware.now >= 51.5);
        const epoch = { beat: playheadClockRef.beat, contextSeconds: playheadClockRef.audioTimeSeconds };
        await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
        const soundedOut = epoch.contextSeconds + (14 - epoch.beat);
        expect(soundedOut).toBeGreaterThan(original.ending.contextSeconds);
        await advanceUntil(() => hardware.now >= original.ending.contextSeconds);
        expect(hardware.flushes).toBe(0);
        expect(transportStore.value?.isRecording).toBe(true);
        await advanceUntil(() => hardware.flushes === 1);
        await recordingLifecycle.waitForCommits();
        const lastRequired = Math.round(soundedOut * hardware.sampleRate) - hardware.zeroFrame - 1;
        expect(hardware.buffer!.getChannelData(0)[lastRequired]).toBe(lastRequired);
        expect(recordedClips()[0]!.endBeat).toBe(14);
        expectProjectProjection();
    });
});
