import '../../../__tests__/punchLoopCapturePlacementHardware';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { activeRecordingRef, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, redo, undo } from '#/modules/Command/useCases';
import { getCrdtDoc } from '#/modules/CrdtDocument/useCases';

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
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadPositionRef } from '../../../stores/playheadPositionRef';
import { playheadWrapCountRef } from '../../../stores/playheadWrapCountRef';
import { transportStore } from '../../../stores/transportStore';
import { recordingLifecycle } from '../../transportControls/recordingLifecycle';
import { stopActiveRecording } from '../../transportControls/stopActiveRecording';
import { toggleRecording } from '../../transportControls/toggleRecording';
import { schedulerSession } from '../schedulerSession';
import { startPlayheadScheduler } from '../startPlayheadScheduler';

beforeEach(fillPunchLoopCapturePorts);

describe('punch audio capture loop placement', () => {
    beforeEach(resetPunchLoopCapturePlacement);

    afterEach(teardownPunchLoopCapturePlacement);

    it('closes an initially unreachable punch at its original out on the first qualifying loop occurrence', async () => {
        hardware.latencySeconds = 0;
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        transportStore.set({ ...transportStore.value!, isPlaying: true });
        startPlayheadScheduler();
        await advanceUntil(() => hardware.starts === 1);
        const initial = schedulerSession.automaticPunch?.read();
        if (initial?.status !== 'open') {
            throw new Error('Valid capture did not admit an open start');
        }
        await advanceUntil(() => playheadWrapCountRef.current >= 2);
        expect(hardware.flushes).toBe(0);
        expect(schedulerSession.automaticPunch?.read()).toMatchObject({
            status: 'open',
            startContextSeconds: initial.startContextSeconds,
        });
        await executeAppAction({ type: 'setLoopRegion', payload: { startBeat: 8, endBeat: 16 } }, { skipUndo: true });
        await tick();
        const bound = schedulerSession.automaticPunch?.read();
        if (bound?.status !== 'bounded') {
            throw new Error('The expanded loop did not admit the original punch out');
        }
        expect(bound.startContextSeconds).toBe(initial.startContextSeconds);
        expect(bound.ending.midiPosition.beat).toBe(14);
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 15 } }, { skipUndo: true });
        await advanceUntil(() => hardware.buffer !== null);
        await recordingLifecycle.waitForCommits();
        const clip = recordedClips()[0]!;
        expect(clip.endBeat).toBe(14);
        expect(lane().takes.filter((take) => take.sourceOffsetBeats !== undefined).length).toBeGreaterThanOrEqual(2);
        const lastRequiredFrame =
            Math.round(bound.ending.contextSeconds * hardware.sampleRate) - hardware.zeroFrame - 1;
        expect(hardware.buffer!.getChannelData(0)[lastRequiredFrame]).toBe(lastRequiredFrame);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expectProjectProjection();
        const takes = structuredClone(lane().takes);
        await undo();
        expect(recordedClips()).toEqual([]);
        await redo();
        expect(recordedClips()).toEqual([clip]);
        expect(lane().takes).toEqual(takes);
        expectProjectProjection();
    });
    it.each([
        { route: 'manual', boundary: 'ordinary' },
        { route: 'punch', boundary: 'ordinary' },
        { route: 'punch', boundary: 'seam' },
        { route: 'punch', boundary: 'late wrap' },
    ] as const)(
        '$route manual terminal places its second pass after $boundary marker edit',
        async ({ route, boundary }) => {
            const expectPunchLoopRegionKept = (): void => {
                expect(transportStore.value).toMatchObject({
                    punchInEnabled: true,
                    punchInBeat: 10,
                    punchOutBeat: 14,
                    loopStart: 8,
                    loopEnd: 12,
                });
            };
            const startManualRecordingAndWait = async (): Promise<void> => {
                toggleRecording();
                await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            };
            const expectPunchCaptureAwaitingStop = (): void => {
                expect(hardware.buffer).toBeNull();
                expect(transportStore.value?.isRecording).toBe(true);
            };
            const expectPendingSeamScheduled = (): void => {
                expect(schedulerSession.pendingSeam).not.toBeNull();
            };
            const runLateWrapStaging = async (): Promise<void> => {
                await advanceUntil(() => playheadPositionRef.current >= 11.75);
                expect(schedulerSession.pendingSeam).toBeNull();
                await executeAppAction(
                    { type: 'setLoopRegion', payload: { startBeat: 8, endBeat: 11.8 } },
                    { skipUndo: true }
                );
                await tick();
                expect(playheadWrapCountRef.current).toBeGreaterThan(2);
            };
            if (route === 'punch') {
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
                expectPunchLoopRegionKept();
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
            expect(hardware.zeroFrame / hardware.sampleRate).toBe(51);
            expect(hardware.correlation).toEqual({ beat: 10, contextSeconds: 51 });
            // Counter is emitted by the real scheduler; two completed pass takes prove staging routes ran.
            await advanceUntil(
                () =>
                    playheadWrapCountRef.current >= 2 &&
                    lane().takes.filter((take) => take.sourceOffsetBeats !== undefined).length >= 2
            );
            const second = lane().takes.find((take) => take.sourceOffsetBeats === 2);
            expect(second).toBeDefined();
            expect(
                lane()
                    .takes.filter((take) => take.sourceOffsetBeats !== undefined)
                    .map((take) => take.sourceOffsetBeats)
            ).toEqual([0, 2]);
            expect(second).not.toHaveProperty('passStartBeats');
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            const punchOut = { ordinary: 11, seam: 11.9, 'late wrap': 11.79 }[boundary];
            await executeAppAction({ type: 'setPunchOut', payload: { beat: punchOut } }, { skipUndo: true });
            expect(transportStore.value?.punchOutBeat).toBe(punchOut);
            if (route === 'punch') {
                if (boundary === 'late wrap') {
                    // Move the loop end onto a rolling playhead below the seam
                    // band. The next ordinary tick takes the real late-wrap arm.
                    await runLateWrapStaging();
                }
                if (boundary === 'ordinary') {
                    await advanceUntil(() => playheadPositionRef.current >= punchOut);
                } else if (boundary === 'seam') {
                    await advanceUntil(() => playheadPositionRef.current >= 11.875);
                    hardware.now += 0.025;
                }
                expectPunchCaptureAwaitingStop();
                if (boundary === 'seam') {
                    expectPendingSeamScheduled();
                }
                await stopActiveRecording();
                await recordingLifecycle.waitForCommits();
            } else {
                await advanceUntil(() => playheadPositionRef.current >= 11);
                await stopActiveRecording();
            }
            flushAutomergeStorageWrites();
            const clips = trackStore.value!.tracks.find((track) => track.id === TRACK_ID)!.clips;
            const raw = getCrdtDoc<Project>('root')!;
            expect(raw.tracks.tracks.find((track) => track.id === TRACK_ID)!.clips).toEqual(clips);
            expect(raw.takeLanes.lanes).toEqual(takeLaneStore.value!.lanes);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expect(undoHistoryStore.value?.past[0]).toMatchObject({
                kind: 'action',
                action: { type: 'commitRecording' },
            });
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: { trackId: TRACK_ID, takeId: second!.id, startBeat: 8, endBeat: 12 },
                },
                { skipUndo: true }
            );
            const resolved = resolveClipsWithComping(TRACK_ID, clips);
            const fragment = resolved.find((clip) => clip.regionEndBeat === 12)!;
            const originSeconds =
                5 +
                (hardware.zeroFrame / hardware.sampleRate - hardware.correlation!.contextSeconds) -
                hardware.latencySeconds;
            const expectedSourceSeconds = 6 - 5 + 5 - originSeconds;
            const actualSourceSeconds = ((fragment.audioOffsetBeats ?? 0) * 60) / 120;
            expect(originSeconds).toBeCloseTo(4.9, 10);
            expect(clips).toHaveLength(1);
            expect(clips[0]?.startBeat).toBe(8);
            expect(clips[0]?.audioOffsetBeats).toBeCloseTo(-1.8, 10);
            expect(activeRecordingRef.current).toEqual([]);
            expect(clips[0]?.endBeat).toBe(12);
            expect(fragment.regionStartBeat).toBe(8);
            expect(actualSourceSeconds).toBeCloseTo(expectedSourceSeconds, 10);
            const frame = Math.round(actualSourceSeconds * hardware.sampleRate);
            expect(frame).toBe(52800);
            const media = fragment.audioBufferId && audioBufferCache.get(fragment.audioBufferId);
            expect(media).toBe(hardware.buffer);
            if (!media) {
                throw new Error('Resolved pass has no captured media');
            }
            expect(media.getChannelData(0)[frame]).toBe(52800);
            const placedPass = lane().takes.find((take) => take.id === second!.id)!;
            expect(placedPass.passAnchorSeconds).toBeCloseTo(-0.9, 10);
            expect(placedPass.passDepthSeconds).toBeCloseTo(1.1, 10);
            expect(getCrdtDoc<Project>('root')!.takeLanes.lanes).toEqual(takeLaneStore.value!.lanes);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();

            // Comp selection is deliberately outside history. One undo still owns
            // the complete recording, and redo retains its clip and pass placement.
            const committedClip = structuredClone(clips[0]);
            const committedTakes = structuredClone(lane().takes);
            await undo();
            flushAutomergeStorageWrites();
            expect(recordedClips()).toEqual([]);
            expect(takeLaneStore.value?.lanes).toEqual([]);
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            expect(undoHistoryStore.value?.future).toHaveLength(1);
            expectProjectProjection();
            await redo();
            flushAutomergeStorageWrites();
            expect(recordedClips()).toEqual([committedClip]);
            expect(lane().takes).toEqual(committedTakes);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expect(undoHistoryStore.value?.future).toHaveLength(0);
            expectProjectProjection();
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: { trackId: TRACK_ID, takeId: second!.id, startBeat: 8, endBeat: 12 },
                },
                { skipUndo: true }
            );
            const replayed = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (clip) => clip.regionEndBeat === 12
            )!;
            expect(replayed.regionStartBeat).toBe(8);
            expect(replayed.audioOffsetBeats).toBeCloseTo(2.2, 10);
            expect(replayed.audioBufferId).toBe(fragment.audioBufferId);
            expectProjectProjection();
        }
    );
    it.each([8, 10])(
        'keeps the rolling run-up on its physical clock through tempo and loop-entry %s edits',
        async (entryBeat) => {
            hardware.now = 51;
            transportStore.set({
                ...transportStore.value!,
                isPlaying: true,
                tempo: 120,
                playheadPosition: 6,
            });
            playheadPositionRef.current = 6;
            playheadClockRef.beat = 6;
            playheadClockRef.audioTimeSeconds = 51;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            expect(hardware.zeroFrame / hardware.sampleRate).toBe(51);

            await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
            expect(transportStore.value?.tempo).toBe(60);
            if (entryBeat === 10) {
                await executeAppAction(
                    { type: 'setLoopRegion', payload: { startBeat: 10, endBeat: 12 } },
                    { skipUndo: true }
                );
            }
            const depth = entryBeat - 6 + 0.1;
            startPlayheadScheduler();
            await advanceUntil(
                () =>
                    playheadWrapCountRef.current >= 1 &&
                    lane().takes.some((take) => take.sourceOffsetBeats === entryBeat - 6)
            );
            const first = lane().takes.find((take) => take.sourceOffsetBeats === entryBeat - 6);
            expect(first).toBeDefined();
            await stopActiveRecording();
            flushAutomergeStorageWrites();

            const placed = lane().takes.find((take) => take.id === first!.id);
            expect(placed!.passDepthSeconds).toBeCloseTo(depth, 10);
            const rawTake = getCrdtDoc<Project>('root')!.takeLanes.lanes[0]?.takes.find(
                (take) => take.id === first!.id
            );
            expect(rawTake!.passDepthSeconds).toBeCloseTo(depth, 10);
            expectProjectProjection();
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: { trackId: TRACK_ID, takeId: first!.id, startBeat: entryBeat, endBeat: 12 },
                },
                { skipUndo: true }
            );
            const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (fragment) => Math.abs(fragment.regionStartBeat - entryBeat) < 1e-9
            );
            expect(selected).toBeDefined();
            const sourceSeconds = ((selected!.audioOffsetBeats ?? 0) * 60) / 60;
            const expectedFrame = Math.round(depth * hardware.sampleRate);
            expect(expectedFrame).toBe(Math.round(depth * hardware.sampleRate));
            expect(hardware.buffer!.getChannelData(0)[expectedFrame]).toBe(Math.round(depth * hardware.sampleRate));
            expect(sourceSeconds).toBeCloseTo(depth, 10);
            const media = selected!.audioBufferId && audioBufferCache.get(selected!.audioBufferId);
            expect(media).toBe(hardware.buffer);
            expect(media && media.getChannelData(0)[Math.round(sourceSeconds * hardware.sampleRate)]).toBe(
                Math.round(depth * hardware.sampleRate)
            );
            const committedClip = structuredClone(recordedClips()[0]);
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
            expectProjectProjection();
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: { trackId: TRACK_ID, takeId: first!.id, startBeat: entryBeat, endBeat: 12 },
                },
                { skipUndo: true }
            );
            const replayed = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (fragment) => Math.abs(fragment.regionStartBeat - entryBeat) < 1e-9
            )!;
            expect(((replayed.audioOffsetBeats ?? 0) * 60) / 60).toBeCloseTo(depth, 10);
            expect(replayed.audioBufferId).toBe(selected!.audioBufferId);
        }
    );
    it.each([10, 7])('moves the first pass clock with loop entry %s after the old entry sounded', async (entryBeat) => {
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 6 });
        playheadPositionRef.current = 6;
        playheadClockRef.beat = 6;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await advanceUntil(() => playheadPositionRef.current >= 8.2);
        expect(playheadPositionRef.current).toBeLessThan(10);
        await executeAppAction(
            { type: 'setLoopRegion', payload: { startBeat: entryBeat, endBeat: 12 } },
            { skipUndo: true }
        );
        await tick();
        const editClock = hardware.now;
        await advanceUntil(() => lane().takes.some((take) => take.sourceOffsetBeats === entryBeat - 6));
        const first = lane().takes.find((take) => take.sourceOffsetBeats === entryBeat - 6)!;
        await stopActiveRecording();
        const depth = entryBeat === 10 ? 2.1 : editClock - 51 + 0.1;
        const placed = lane().takes.find((take) => take.id === first.id)!;
        expect(placed.startBeat).toBe(entryBeat);
        expect(placed.passDepthSeconds).toBeCloseTo(depth, 10);
        expectProjectProjection();
        await executeAppAction(
            {
                type: 'setCompRegion',
                payload: { trackId: TRACK_ID, takeId: first.id, startBeat: entryBeat, endBeat: 12 },
            },
            { skipUndo: true }
        );
        const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
            (clip) => clip.regionStartBeat === entryBeat
        )!;
        const sourceSeconds = (selected.audioOffsetBeats ?? 0) / 2;
        expect(sourceSeconds).toBeCloseTo(depth, 10);
        const media = selected.audioBufferId && audioBufferCache.get(selected.audioBufferId);
        expect(media).toBe(hardware.buffer);
        expect(media && media.getChannelData(0)[Math.round(sourceSeconds * hardware.sampleRate)]).toBe(
            Math.round(depth * hardware.sampleRate)
        );
        const takes = structuredClone(lane().takes);
        const clips = structuredClone(recordedClips());
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        await undo();
        expect(recordedClips()).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expectProjectProjection();
        await redo();
        expect(recordedClips()).toEqual(clips);
        expect(lane().takes).toEqual(takes);
        expectProjectProjection();
    });
    it('preserves the completed first pass clock when a later loop entry moves', async () => {
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 6 });
        playheadPositionRef.current = 6;
        playheadClockRef.beat = 6;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await advanceUntil(() => playheadWrapCountRef.current >= 1 && playheadPositionRef.current >= 8.2);
        const first = lane().takes.find((take) => take.sourceOffsetBeats === 2)!;
        expect(first).toBeDefined();
        await executeAppAction({ type: 'setLoopRegion', payload: { startBeat: 10, endBeat: 12 } }, { skipUndo: true });
        await advanceUntil(() => playheadWrapCountRef.current >= 2);
        await stopActiveRecording();
        const placed = lane().takes.find((take) => take.id === first.id)!;
        expect(placed.startBeat).toBe(8);
        expect(placed.passDepthSeconds).toBeCloseTo(1.1, 10);
        const editedPass = lane().takes.find((take) => take.startBeat === 10 && take.id !== first.id)!;
        expect(editedPass.passDepthSeconds).toBeCloseTo(4.1, 10);
        expectProjectProjection();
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
        await executeAppAction(
            { type: 'setCompRegion', payload: { trackId: TRACK_ID, takeId: first.id, startBeat: 8, endBeat: 12 } },
            { skipUndo: true }
        );
        const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find((clip) => clip.regionStartBeat === 8)!;
        expect((selected.audioOffsetBeats ?? 0) / 2).toBeCloseTo(1.1, 10);
        expect(hardware.buffer!.getChannelData(0)[52800]).toBe(52800);
        await executeAppAction(
            {
                type: 'setCompRegion',
                payload: { trackId: TRACK_ID, takeId: editedPass.id, startBeat: 10, endBeat: 12 },
            },
            { skipUndo: true }
        );
        const selectedEdited = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
            (clip) => clip.regionStartBeat === 10
        )!;
        const sourceSeconds = (selectedEdited.audioOffsetBeats ?? 0) / 2;
        expect(sourceSeconds).toBeCloseTo(4.1, 10);
        expect(hardware.buffer!.getChannelData(0)[Math.round(sourceSeconds * hardware.sampleRate)]).toBe(196800);
    });
    it('keeps the first short-loop pass on its physical run-up entry and late wrap', async () => {
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 7.9, loopEnd: 8.1 });
        playheadPositionRef.current = 7.9;
        playheadClockRef.beat = 7.9;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await tick(0.01);
        expect(hardware.now).toBeLessThan(51.05);
        expect(schedulerSession.pendingSeam).toBeNull();
        await advanceUntil(() => playheadWrapCountRef.current >= 2);
        const first = lane().takes.find((take) => take.sourceOffsetBeats !== undefined);
        expect(first).toBeDefined();
        await stopActiveRecording();
        const committed = lane().takes.find((take) => take.id === first!.id)!;
        expect(committed.passDepthSeconds).toBeCloseTo(0.15, 10);
        expectProjectProjection();
        await executeAppAction(
            { type: 'setCompRegion', payload: { trackId: TRACK_ID, takeId: committed.id, startBeat: 8, endBeat: 8.1 } },
            { skipUndo: true }
        );
        const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
            (clip) => Math.abs(clip.regionStartBeat - 8) < 1e-9
        )!;
        const sourceSeconds = (selected.audioOffsetBeats ?? 0) / 2;
        expect(sourceSeconds).toBeCloseTo(0.15, 10);
        expect(hardware.buffer!.getChannelData(0)[Math.round(sourceSeconds * hardware.sampleRate)]).toBe(7200);
    });
    it('dates the first physical entry when a loop edit moves its start behind the run-up', async () => {
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 6 });
        playheadPositionRef.current = 6;
        playheadClockRef.beat = 6;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await tick(0.1);
        await executeAppAction({ type: 'setLoopRegion', payload: { startBeat: 5, endBeat: 12 } }, { skipUndo: true });
        await tick(0.01);
        const entryClock = hardware.now;
        await advanceUntil(() => lane().takes.some((take) => take.sourceOffsetBeats === 0));
        const first = lane().takes.find((take) => take.sourceOffsetBeats === 0)!;
        await stopActiveRecording();
        expect(lane().takes.find((take) => take.id === first.id)!.passDepthSeconds).toBeCloseTo(
            entryClock - 51 + hardware.latencySeconds,
            10
        );
        expectProjectProjection();
    });
});
