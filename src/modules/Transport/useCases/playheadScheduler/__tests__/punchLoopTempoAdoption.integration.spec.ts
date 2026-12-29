import '../../../__tests__/punchLoopCapturePlacementHardware';

import { clone as cloneAutomergeDoc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { activeRecordingRef, takeLaneStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, redo, undo } from '#/modules/Command/useCases';
import { getCrdtDoc, replaceCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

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
    type Project,
} from '../../../__tests__/punchLoopCapturePlacementHarness';
import { secondsBetweenBeats } from '../../../models/TempoMap';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadPositionRef } from '../../../stores/playheadPositionRef';
import { playheadWrapCountRef } from '../../../stores/playheadWrapCountRef';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { transportStore } from '../../../stores/transportStore';
import { getTransportHandlers } from '../../getTransportHandlers';
import { resolveTempoAtBeat } from '../../tempoMap/resolveTempoAtBeat';
import { recordingLifecycle } from '../../transportControls/recordingLifecycle';
import { stopPlayback } from '../../transportControls/stopPlayback';
import { toggleRecording } from '../../transportControls/toggleRecording';
import { schedulerSession } from '../schedulerSession';
import { startPlayheadScheduler } from '../startPlayheadScheduler';

beforeEach(fillPunchLoopCapturePorts);

describe('punch audio capture loop placement', () => {
    beforeEach(resetPunchLoopCapturePlacement);

    afterEach(teardownPunchLoopCapturePlacement);

    it.each([
        { route: 'manual', observation: 'scheduler' },
        { route: 'punch', observation: 'scheduler' },
        { route: 'manual', observation: 'terminal' },
        { route: 'punch', observation: 'terminal' },
    ] as const)(
        '$route retains a sounded seam through a tempo edit before its $observation observation',
        async ({ route, observation }) => {
            hardware.now = 51;
            hardware.deferFirstFrame = true;
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
            if (route === 'punch') {
                transportStore.set({ ...transportStore.value!, isPlaying: false });
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 11.8 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
                transportStore.set({ ...transportStore.value!, isPlaying: true });
            }
            startPlayheadScheduler();
            if (route === 'manual') {
                toggleRecording();
            }
            await tick(0.01);
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
            expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);
            // Chronological producer publication: the seam sounds, then PCM starts,
            // then the real Command edits tempo, all before the next scheduler tick.
            hardware.now = 51.125;
            hardware.zeroFrame = Math.round(hardware.now * hardware.sampleRate);
            hardware.now = 51.15;
            await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
            if (observation === 'scheduler') {
                await tick(0.01);
            }
            hardware.now = 51.4;
            await stopPlayback();
            const clips = structuredClone(recordedClips());
            const takes = structuredClone(lane().takes);
            const clip = clips[0]!;
            const origin =
                secondsBetweenBeats(tempoMapStore.value!.changes, 0, clip.startBeat, 60) - (clip.audioOffsetBeats ?? 0);
            // A seam still within the input latency did not sound before sample
            // zero, so the origin stays in the pass that was sounding then.
            expect(origin).toBeCloseTo(5.925, 10);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();
            await undo();
            expect(recordedClips()).toEqual([]);
            expect(takeLaneStore.value?.lanes).toEqual([]);
            expectProjectProjection();
            await redo();
            expect(recordedClips()).toEqual(clips);
            expect(lane().takes).toEqual(takes);
            expectProjectProjection();
        }
    );
    it.each([
        { route: 'manual', publication: 'pending', firstFrame: 51.2, origin: 8.06 },
        { route: 'punch', publication: 'pending', firstFrame: 51.2, origin: 8.06 },
        { route: 'manual', publication: 'torn', firstFrame: 51.2, origin: 8.06 },
        { route: 'punch', publication: 'torn', firstFrame: 51.2, origin: 8.06 },
        { route: 'manual', publication: 'pending', firstFrame: 51.155, origin: 5.955 },
        { route: 'punch', publication: 'torn', firstFrame: 51.155, origin: 5.955 },
    ] as const)(
        '$route places $publication PCM at $firstFrame across a sounded seam and tempo adoption',
        async ({ route, publication, firstFrame, origin }) => {
            hardware.now = 51;
            hardware.deferFirstFrame = true;
            hardware.tornFirstFrame = publication === 'torn';
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
            if (route === 'punch') {
                transportStore.set({ ...transportStore.value!, isPlaying: false });
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 11.8 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
                transportStore.set({ ...transportStore.value!, isPlaying: true });
            }
            startPlayheadScheduler();
            if (route === 'manual') {
                toggleRecording();
            }
            await tick(0.01);
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
            expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);
            hardware.now = 51.15;
            await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
            if (firstFrame < 51.16) {
                hardware.zeroFrame = Math.round(firstFrame * hardware.sampleRate);
            }
            await tick(0.01);
            hardware.zeroFrame = Math.round(firstFrame * hardware.sampleRate);
            await tick(0.05);
            hardware.now = 51.4;
            await stopPlayback();
            const clip = recordedClips()[0]!;
            const mediaOrigin =
                secondsBetweenBeats(tempoMapStore.value!.changes, 0, clip.startBeat, 60) - (clip.audioOffsetBeats ?? 0);
            // The browser adopts tempo when its scheduler cuts the old look-ahead
            // at 51.16. Beat 8.12 then advances at 60 BPM to 8.16 at sample zero;
            // captured 100 ms latency puts media at 8.06. Earlier PCM keeps its map.
            expect(mediaOrigin).toBeCloseTo(origin, 10);
            const expectedStart = route === 'punch' ? 8 : Math.min(origin, 8);
            expect(clip.startBeat).toBeCloseTo(expectedStart, 10);
            expect(clip.audioOffsetBeats ?? 0).toBeCloseTo(expectedStart - origin, 10);
            expect(hardware.buffer!.duration).toBeCloseTo(51.4 - firstFrame, 10);
            expectProjectProjection();
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            const clips = structuredClone(recordedClips());
            const takes = structuredClone(lane().takes);
            await undo();
            expect(recordedClips()).toEqual([]);
            expectProjectProjection();
            await redo();
            expect(recordedClips()).toEqual(clips);
            expect(lane().takes).toEqual(takes);
            expectProjectProjection();
        }
    );
    it.each(['manual', 'punch'] as const)(
        '%s places delayed admission after tempo adoption tied to the sounded seam',
        async (route) => {
            hardware.now = 51;
            let admit!: () => void;
            hardware.admissionGate = new Promise<void>((resolve) => {
                admit = resolve;
            });
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
            if (route === 'punch') {
                transportStore.set({ ...transportStore.value!, isPlaying: false });
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 11.8 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
                transportStore.set({ ...transportStore.value!, isPlaying: true });
            }
            startPlayheadScheduler();
            if (route === 'manual') {
                toggleRecording();
            }
            await tick(0.01);
            await vi.waitFor(() => expect(hardware.starts).toBe(1), { interval: 1 });
            expect(activeRecordingRef.current).toHaveLength(route === 'manual' ? 0 : 1);
            expect(hardware.zeroFrame).toBe(0);
            expect(hardware.correlation).toBeNull();
            expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);
            await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
            await tick(0.09);
            expect(hardware.now).toBe(51.1);
            expect(playheadClockRef.beat).toBeCloseTo(8, 10);
            hardware.now = 51.2;
            admit();
            await vi.waitFor(() => expect(hardware.correlation).not.toBeNull(), { interval: 1 });
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
            expect(hardware.zeroFrame).toBe(2457600);
            hardware.now = 51.4;
            await stopPlayback();
            const clip = recordedClips()[0]!;
            const mediaOrigin =
                secondsBetweenBeats(tempoMapStore.value!.changes, 0, clip.startBeat, 60) - (clip.audioOffsetBeats ?? 0);
            expect(mediaOrigin).toBeCloseTo(8, 10);
            expect(clip.startBeat).toBeCloseTo(8, 10);
            expect(clip.audioOffsetBeats ?? 0).toBeCloseTo(0, 10);
            expect(hardware.buffer!.duration).toBeCloseTo(0.2, 10);
            expect(hardware.buffer!.length).toBe(9600);
            expect(hardware.buffer!.getChannelData(0)[0]).toBe(0);
            expect(hardware.buffer!.getChannelData(0)[9599]).toBe(9599);
            expectProjectProjection();
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            const clips = structuredClone(recordedClips());
            const takes = structuredClone(lane().takes);
            await undo();
            expect(recordedClips()).toEqual([]);
            expect(takeLaneStore.value?.lanes.flatMap((row) => row.takes)).toEqual([]);
            expectProjectProjection();
            await redo();
            expect(recordedClips()).toEqual(clips);
            expect(lane().takes).toEqual(takes);
            expectProjectProjection();
        }
    );
    it.each([
        { firstFrame: 51.15, originSeconds: 5.95, owner: 'current' },
        { firstFrame: 51.25, originSeconds: 8.05, owner: 'current' },
        { firstFrame: 51.35, originSeconds: 16.15, owner: 'current' },
        { firstFrame: 51.35, originSeconds: 16.15, owner: 'replaced' },
    ] as const)(
        'selects the eligible queued tied epoch for first PCM at $firstFrame with its $owner owner',
        async ({ firstFrame, originSeconds, owner }) => {
            hardware.now = 51;
            hardware.deferFirstFrame = true;
            hardware.hideFirstFrame = true;
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
            playheadClockRef.beat = 11.8;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 11.8;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
            expect(hardware.zeroFrame).toBe(0);

            // Exercise the real observer's queued-consumer contract. These tied
            // anchors are dated occurrences, not distinct scheduler ticks.
            hardware.now = 51.1;
            recordingLifecycle.observeCaptureClock(8, 51.1, true, undefined, 4);
            hardware.now = 51.2;
            await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
            recordingLifecycle.observeCaptureClock(8, 51.1, true, 51.2, 8);
            hardware.now = 51.3;
            await executeAppAction({ type: 'setTempo', payload: { bpm: 30 } }, { skipUndo: true });
            recordingLifecycle.observeCaptureClock(8, 51.1, true, 51.3, 16);
            hardware.zeroFrame = Math.round(firstFrame * hardware.sampleRate);
            hardware.now = 51.4;
            let releaseFlush = () => {};
            if (owner === 'replaced') {
                hardware.flushGate = new Promise<void>((resolve) => {
                    releaseFlush = resolve;
                });
            } else {
                hardware.hideFirstFrame = false;
                recordingLifecycle.observeCaptureClock(8, 51.4, false);
            }
            hardware.now = 51.5;
            const stopping = stopPlayback();
            let successor: { tracks: string; takeLanes: string } | undefined;
            const replaceOwnerWhileStopping = async (): Promise<{ tracks: string; takeLanes: string }> => {
                await vi.waitFor(() => expect(hardware.flushes).toBe(1), { interval: 1 });
                flushAutomergeStorageWrites();
                replaceCrdtDoc({ id: 'root', doc: cloneAutomergeDoc(getCrdtDoc('root')!) });
                const root = getCrdtDoc<Project>('root')!;
                const next = { tracks: JSON.stringify(root.tracks), takeLanes: JSON.stringify(root.takeLanes) };
                hardware.hideFirstFrame = false;
                releaseFlush();
                return next;
            };
            const expectReplacedOwnerDiscarded = (next: { tracks: string; takeLanes: string }): void => {
                expect(JSON.stringify(getCrdtDoc<Project>('root')!.tracks)).toBe(next.tracks);
                expect(JSON.stringify(getCrdtDoc<Project>('root')!.takeLanes)).toBe(next.takeLanes);
                expect(undoHistoryStore.value?.past).toEqual([]);
                expect(notifyUser).toHaveBeenCalledWith(
                    'Recording stopped — the project switched branches while the take was finishing, so it was not kept.',
                    'warning'
                );
                expectProjectProjection();
            };
            if (owner === 'replaced') {
                successor = await replaceOwnerWhileStopping();
            }
            await stopping;
            const frameCount = Math.round((51.5 - firstFrame) * hardware.sampleRate);
            expect(hardware.buffer!.length).toBe(frameCount);
            expect(hardware.buffer!.getChannelData(0)[0]).toBe(0);
            expect(hardware.buffer!.getChannelData(0)[frameCount - 1]).toBe(frameCount - 1);
            expect(hardware.buffer!.getChannelData(0)[frameCount]).toBeUndefined();
            if (owner === 'replaced') {
                expectReplacedOwnerDiscarded(successor!);
                return;
            }
            const clips = structuredClone(recordedClips());
            const takes = structuredClone(lane().takes);
            const clip = clips[0]!;
            const clipTempo = resolveTempoAtBeat({
                changes: tempoMapStore.value!.changes,
                beat: clip.startBeat,
                defaultTempo: 30,
            });
            const mediaOriginSeconds =
                secondsBetweenBeats(tempoMapStore.value!.changes, 0, clip.startBeat, 30) -
                ((clip.audioOffsetBeats ?? 0) * 60) / clipTempo;
            expect(mediaOriginSeconds).toBeCloseTo(originSeconds, 10);
            expect(audioBufferCache.get(clip.audioBufferId!)).toBe(hardware.buffer);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();
            await undo();
            expect(recordedClips()).toEqual([]);
            expect(takeLaneStore.value?.lanes).toEqual([]);
            expectProjectProjection();
            await redo();
            expect(recordedClips()).toEqual(clips);
            expect(lane().takes).toEqual(takes);
            expect(audioBufferCache.get(clip.audioBufferId!)).toBe(hardware.buffer);
            expectProjectProjection();
        }
    );
    it('keeps pending PCM on the sounded seam when an optimistic tempo command aborts before adoption', async () => {
        hardware.now = 51;
        hardware.deferFirstFrame = true;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
        startPlayheadScheduler();
        toggleRecording();
        await tick(0.01);
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
        expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);
        const handlers = getTransportHandlers();
        const setTempoHandler = handlers.setTempo;
        if (setTempoHandler.previewExecution !== 'isolated-project') {
            throw new Error('Expected synchronous project tempo write');
        }
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap({
            ...handlers,
            setTempo: {
                ...setTempoHandler,
                execute: (action) => {
                    setTempoHandler.execute(action);
                    expect(transportStore.value?.tempo).toBe(60);
                    throw new Error('Refuse optimistic tempo before commit');
                },
            },
        });
        hardware.now = 51.15;
        await expect(executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true })).rejects.toThrow(
            'Refuse optimistic tempo before commit'
        );
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(handlers);
        expect(transportStore.value?.tempo).toBe(120);
        await tick(0.01);
        hardware.zeroFrame = Math.round(51.2 * hardware.sampleRate);
        await tick(0.05);
        hardware.now = 51.4;
        await stopPlayback();
        const clip = recordedClips()[0]!;
        expect(clip.startBeat - (clip.audioOffsetBeats ?? 0)).toBeCloseTo(8, 10);
        expectProjectProjection();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
    });
    it.each([1, 3])('places manual PCM whose first frame arrives after %s rolling loop wraps', async (wraps) => {
        hardware.now = 51;
        hardware.deferFirstFrame = true;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
        playheadPositionRef.current = 11.8;
        playheadClockRef.beat = 11.8;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await advanceUntil(() => playheadWrapCountRef.current >= wraps);
        const firstFrameBeat = playheadClockRef.beat;
        hardware.zeroFrame = Math.round(hardware.now * hardware.sampleRate);
        await advanceUntil(() => playheadWrapCountRef.current >= wraps + 1);
        await stopPlayback();
        const [clip] = recordedClips();
        expect(clip).toBeDefined();
        // At 120 BPM, sample zero starts 0.2 beat before the published
        // post-wrap position; the 100 ms latency puts the performed sound in
        // the pass that was sounding: one loop (4 beats) earlier.
        const firstMediaBeat = clip!.startBeat - (clip!.audioOffsetBeats ?? 0);
        expect(firstMediaBeat).toBeCloseTo(firstFrameBeat - 0.2 + 4, 6);
        expectProjectProjection();
        expect(lane().takes.every((take) => take.passDepthSeconds === undefined || take.passDepthSeconds >= 0)).toBe(
            true
        );
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        const committedClips = structuredClone(recordedClips());
        const committedTakes = structuredClone(lane().takes);
        await undo();
        expect(recordedClips()).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expectProjectProjection();
        await redo();
        expect(recordedClips()).toEqual(committedClips);
        expect(lane().takes).toEqual(committedTakes);
        expectProjectProjection();
        const capturedPass = lane().takes.find((take) => take.startBeat === 8)!;
        await executeAppAction(
            {
                type: 'setCompRegion',
                payload: { trackId: TRACK_ID, takeId: capturedPass.id, startBeat: 8, endBeat: 12 },
            },
            { skipUndo: true }
        );
        const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find((take) => take.regionStartBeat === 8)!;
        const sourceSeconds = (selected.audioOffsetBeats ?? 0) / 2;
        expect(sourceSeconds).toBeCloseTo(0.075, 10);
        expect(hardware.buffer!.getChannelData(0)[Math.round(sourceSeconds * hardware.sampleRate)]).toBe(3600);
    });
});
