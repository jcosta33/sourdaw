import '../../../__tests__/punchLoopCapturePlacementHardware';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { activeRecordingRef } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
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
import { setGestureClockSource } from '../../../stores/gestureClockSource';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadPositionRef } from '../../../stores/playheadPositionRef';
import { playheadWrapCountRef } from '../../../stores/playheadWrapCountRef';
import { transportStore } from '../../../stores/transportStore';
import { stopActiveRecording } from '../../transportControls/stopActiveRecording';
import { stopPlayback } from '../../transportControls/stopPlayback';
import { toggleRecording } from '../../transportControls/toggleRecording';
import { schedulerSession } from '../schedulerSession';
import { startPlayheadScheduler } from '../startPlayheadScheduler';

beforeEach(fillPunchLoopCapturePorts);

describe('punch audio capture loop placement', () => {
    beforeEach(resetPunchLoopCapturePlacement);

    afterEach(teardownPunchLoopCapturePlacement);

    it('stages a late native wrap once when the browser has not reached its seam horizon', async () => {
        hardware.latencySeconds = 0;
        hardware.now = 51;
        hardware.nativeCursorBeat = (now) => 8 + ((3.7 + (now - 51) * 2) % 4);
        setGestureClockSource({
            getAudioTimeSeconds: () => hardware.now,
            readNativeCursorBeats: () => hardware.nativeCursorBeat?.(hardware.now) ?? null,
        });
        // The browser integration trails the native cursor by 0.4 beats, so
        // 0.2 s later the native engine has wrapped (8.1) while the browser
        // stands at 11.7 with its look-ahead horizon short of the seam.
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.3 });
        playheadPositionRef.current = 11.3;
        playheadClockRef.beat = 11.3;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await tick(0.2);
        expect(playheadClockRef.beat).toBeCloseTo(11.7, 10);
        expect(schedulerSession.pendingSeam).toBeNull();
        await tick(0.01);
        hardware.now = 51.25;
        await stopPlayback();
        const placed = lane().takes.filter((take) => take.passDepthSeconds !== undefined);
        expect(placed).toHaveLength(2);
        const first = placed.find((take) => take.sourceOffsetBeats === 0)!;
        expect(first.startBeat).toBeCloseTo(11.7, 10);
        expect(first.endBeat).toBeCloseTo(12, 10);
        const second = placed.find((take) => take.startBeat === 8)!;
        expect(second.passDepthSeconds).toBeCloseTo(0.15, 10);
        expect(second.passSourceEndSeconds).toBeCloseTo(0.25, 10);
        expect(second.endBeat).toBeCloseTo(8.2, 10);
        expect(hardware.buffer!.getChannelData(0)[7200]).toBe(7200);
        expect(hardware.buffer!.length).toBe(12000);
        expectProjectProjection();
    });
    it.each(['native', 'browser'] as const)(
        'hands a planned audio boundary to %s without duplicating its take',
        async (destination) => {
            hardware.latencySeconds = 0;
            hardware.now = 51;
            const carrier = (now: number) => 8 + ((3.8 + (now - 51) * 2) % 4);
            hardware.nativeCursorBeat = destination === 'browser' ? carrier : null;
            setGestureClockSource({
                getAudioTimeSeconds: () => hardware.now,
                readNativeCursorBeats: () => hardware.nativeCursorBeat?.(hardware.now) ?? null,
            });
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
            playheadPositionRef.current = 11.8;
            playheadClockRef.beat = 11.8;
            playheadClockRef.audioTimeSeconds = 51;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            startPlayheadScheduler();
            await tick(0.01);
            const plannedId = lane().takes.find((take) => take.sourceOffsetBeats === 0)!.id;
            hardware.nativeCursorBeat = destination === 'native' ? carrier : null;
            await tick(0.015);
            await tick(0.075);
            await tick(0.025);
            hardware.now = 51.25;
            await stopPlayback();
            const placed = lane().takes.filter((take) => take.passDepthSeconds !== undefined);
            expect(placed).toHaveLength(2);
            expect(placed.find((take) => take.sourceOffsetBeats === 0)?.id).toBe(plannedId);
            expect(placed.find((take) => take.id === plannedId)?.passSourceEndSeconds).toBeCloseTo(0.1, 10);
            const incoming = placed.find((take) => take.id !== plannedId)!;
            expect(incoming.passDepthSeconds).toBeCloseTo(0.1, 10);
            expect(incoming.passSourceEndSeconds).toBeCloseTo(0.25, 10);
            expect(hardware.buffer!.length).toBe(12000);
            expect(hardware.buffer!.getChannelData(0)[4800]).toBe(4800);
            expectProjectProjection();
        }
    );
    it.each(['loop edit', 'follow jump'] as const)(
        'replaces an unsounded native boundary on a %s and retains its captured entry',
        async (change) => {
            hardware.latencySeconds = 0;
            hardware.now = 51;
            hardware.nativeCursorBeat = (now) => 8 + ((3.8 + (now - 51) * 2) % 4);
            setGestureClockSource({
                getAudioTimeSeconds: () => hardware.now,
                readNativeCursorBeats: () => hardware.nativeCursorBeat?.(hardware.now) ?? null,
            });
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.6 });
            playheadPositionRef.current = 11.6;
            playheadClockRef.beat = 11.6;
            playheadClockRef.audioTimeSeconds = 51;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            startPlayheadScheduler();
            const plannedId = lane().takes.find((take) => take.sourceOffsetBeats === 0)!.id;
            if (change === 'loop edit') {
                await executeAppAction(
                    { type: 'setLoopRegion', payload: { startBeat: 8, endBeat: 11.9 } },
                    { skipUndo: true }
                );
                hardware.nativeCursorBeat = (now) => 8 + ((3.8 + (now - 51) * 2) % 3.9);
            } else {
                hardware.followJump = 9;
            }
            await tick(0.025);
            if (change === 'follow jump') {
                hardware.followJump = null;
                hardware.nativeCursorBeat = (now) => 9 + (now - 51.025) * 2;
            }
            await tick(0.05);
            hardware.now = 51.15;
            await stopPlayback();
            const placed = lane().takes.filter((take) => take.passDepthSeconds !== undefined);
            expect(placed).toHaveLength(2);
            const first = placed.find((take) => take.id === plannedId)!;
            const boundarySeconds = change === 'loop edit' ? 0.05 : 0.025;
            expect(first.passDepthSeconds).toBeCloseTo(0, 10);
            expect(first.passSourceEndSeconds).toBeCloseTo(boundarySeconds, 10);
            expect(first.startBeat).toBeCloseTo(11.8, 10);
            expect(first.endBeat).toBeCloseTo(11.8 + boundarySeconds * 2, 10);
            const incoming = placed.find((take) => take.id !== plannedId)!;
            expect(incoming.startBeat).toBe(change === 'loop edit' ? 8 : 9);
            expect(incoming.passDepthSeconds).toBeCloseTo(boundarySeconds, 10);
            expect(incoming.passSourceEndSeconds).toBeCloseTo(0.15, 10);
            expect(hardware.buffer!.getChannelData(0)[Math.round(boundarySeconds * hardware.sampleRate)]).toBe(
                Math.round(boundarySeconds * hardware.sampleRate)
            );
            expectProjectProjection();
        }
    );
    it('replaces a cancelled planned seam with the edit clock and keeps the next pass PCM in order', async () => {
        transportStore.set({ ...transportStore.value!, playheadPosition: 10 });
        toggleRecording();
        await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
        const preRollSeconds = playheadClockRef.audioTimeSeconds - hardware.zeroFrame / hardware.sampleRate;
        await advanceUntil(() => schedulerSession.pendingSeam !== null);
        const plannedSeam = schedulerSession.pendingSeam!.seamAudioTime;
        const first = lane().takes.find((take) => take.sourceOffsetBeats === 0)!;
        for (
            let index = 0;
            index < 4 && hardware.now + 0.02 < plannedSeam && playheadClockRef.beat + 0.04 < 12;
            index++
        ) {
            await tick(0.01);
        }
        expect(hardware.now).toBeLessThan(plannedSeam);
        const oldPair = structuredClone(playheadClockRef);
        await executeAppAction({ type: 'setTempo', payload: { bpm: 210 } }, { skipUndo: true });
        await executeAppAction(
            { type: 'setLoopRegion', payload: { startBeat: 11.9, endBeat: 12 } },
            { skipUndo: true }
        );
        await tick(0.01);
        const editClock = hardware.now;
        expect(editClock).toBeLessThan(plannedSeam);
        const incomingBeat = playheadClockRef.beat;
        const dyingEndBeat = oldPair.beat + (editClock - oldPair.audioTimeSeconds) * 2;
        const soundedWrapsAtEdit = playheadWrapCountRef.current;
        // Every seam the audio crosses counts and stages its own pass, several
        // per tick in a region this short, so wait for the capture to cover the
        // third pass (the PCM trails the clock by the input latency) rather
        // than for a number of ticks.
        const thirdPassEnd = editClock + ((12 - incomingBeat) * 60) / 210 + ((12 - 11.9) * 60) / 210;
        await advanceUntil(
            () =>
                lane().takes.filter((take) => take.sourceOffsetBeats !== undefined).length >= 3 &&
                playheadWrapCountRef.current >= soundedWrapsAtEdit + 3 &&
                hardware.now - hardware.latencySeconds >= thirdPassEnd
        );
        const second = lane().takes.filter((take) => take.sourceOffsetBeats !== undefined)[1]!;
        const third = lane().takes.filter((take) => take.sourceOffsetBeats !== undefined)[2]!;
        await stopActiveRecording();
        flushAutomergeStorageWrites();
        const firstPassDepthSeconds = hardware.latencySeconds + preRollSeconds;
        expect(lane().takes.find((take) => take.id === first.id)?.endBeat).toBeCloseTo(dyingEndBeat, 10);
        expect(lane().takes.find((take) => take.id === first.id)?.passDepthSeconds).toBeCloseTo(
            firstPassDepthSeconds,
            10
        );
        await executeAppAction(
            {
                type: 'setCompRegion',
                payload: { trackId: TRACK_ID, takeId: first.id, startBeat: 10, endBeat: dyingEndBeat },
            },
            { skipUndo: true }
        );
        const selectedFirst = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
            (clip) => clip.regionStartBeat === 10
        )!;
        const firstSourceSeconds = ((selectedFirst.audioOffsetBeats ?? 0) * 60) / 210;
        expect(firstSourceSeconds).toBeCloseTo(firstPassDepthSeconds, 10);
        const firstMedia = selectedFirst.audioBufferId && audioBufferCache.get(selectedFirst.audioBufferId);
        expect(firstMedia && firstMedia.getChannelData(0)[Math.round(firstSourceSeconds * hardware.sampleRate)]).toBe(
            Math.round(firstPassDepthSeconds * hardware.sampleRate)
        );
        const placedSecond = lane().takes.find((take) => take.id === second.id)!;
        const expectedDepth = editClock - hardware.zeroFrame / hardware.sampleRate + hardware.latencySeconds;
        expect(placedSecond.passDepthSeconds).toBeCloseTo(expectedDepth, 10);
        expect(
            getCrdtDoc<Project>('root')!.takeLanes.lanes[0]!.takes.find((take) => take.id === second.id)
                ?.passDepthSeconds
        ).toBeCloseTo(expectedDepth, 10);
        await executeAppAction(
            { type: 'setCompRegion', payload: { trackId: TRACK_ID, takeId: second.id, startBeat: 11.9, endBeat: 12 } },
            { skipUndo: true }
        );
        const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
            (clip) => clip.regionStartBeat === placedSecond.startBeat
        )!;
        const sourceSeconds = ((selected.audioOffsetBeats ?? 0) * 60) / 210;
        expect(sourceSeconds).toBeCloseTo(expectedDepth, 10);
        const media = selected.audioBufferId && audioBufferCache.get(selected.audioBufferId);
        expect(media && media.getChannelData(0)[Math.round(sourceSeconds * hardware.sampleRate)]).toBe(
            Math.round(expectedDepth * hardware.sampleRate)
        );
        const thirdDepth = expectedDepth + ((12 - incomingBeat) * 60) / 210;
        expect(lane().takes.find((take) => take.id === third.id)?.passDepthSeconds).toBeCloseTo(thirdDepth, 10);
        expect(thirdDepth).toBeGreaterThan(expectedDepth);
        await executeAppAction(
            { type: 'setCompRegion', payload: { trackId: TRACK_ID, takeId: third.id, startBeat: 11.9, endBeat: 12 } },
            { skipUndo: true }
        );
        const selectedThird = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
            (clip) => clip.regionStartBeat === 11.9
        )!;
        const thirdSource = ((selectedThird.audioOffsetBeats ?? 0) * 60) / 210;
        expect(thirdSource).toBeCloseTo(thirdDepth, 10);
        expect(media && media.getChannelData(0)[Math.round(thirdSource * hardware.sampleRate)]).toBe(
            Math.round(thirdDepth * hardware.sampleRate)
        );
        const committedTakes = structuredClone(lane().takes);
        const committedClip = structuredClone(recordedClips()[0]);
        await undo();
        flushAutomergeStorageWrites();
        expect(recordedClips()).toEqual([]);
        expectProjectProjection();
        await redo();
        flushAutomergeStorageWrites();
        expect(recordedClips()).toEqual([committedClip]);
        expect(lane().takes).toEqual(committedTakes);
        expectProjectProjection();
        await executeAppAction(
            { type: 'setCompRegion', payload: { trackId: TRACK_ID, takeId: third.id, startBeat: 11.9, endBeat: 12 } },
            { skipUndo: true }
        );
        const replayed = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
            (clip) => clip.regionStartBeat === 11.9
        )!;
        expect(((replayed.audioOffsetBeats ?? 0) * 60) / 210).toBeCloseTo(thirdDepth, 10);
        expect(replayed.audioBufferId).toBe(selectedThird.audioBufferId);
    });
    it('retires a planned boundary when a follow action relocates its recording before the seam sounds', async () => {
        transportStore.set({ ...transportStore.value!, playheadPosition: 10 });
        toggleRecording();
        await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
        await advanceUntil(() => schedulerSession.pendingSeam !== null);
        const first = lane().takes.find((take) => take.sourceOffsetBeats === 0)!;
        const previousPair = structuredClone(playheadClockRef);
        hardware.followJump = 10;
        await tick(0.01);
        const jumpClock = hardware.now;
        hardware.followJump = null;
        const dyingBeat = previousPair.beat + (jumpClock - previousPair.audioTimeSeconds) * 2;
        expect(schedulerSession.pendingSeam).toBeNull();
        await advanceUntil(() => lane().takes.filter((take) => take.sourceOffsetBeats !== undefined).length >= 2);
        const second = lane().takes.filter((take) => take.sourceOffsetBeats !== undefined)[1]!;
        await stopActiveRecording();
        expect(lane().takes.find((take) => take.id === first.id)?.endBeat).toBeCloseTo(dyingBeat, 10);
        expect(lane().takes.find((take) => take.id === second.id)?.startBeat).toBe(10);
        expect(lane().takes.find((take) => take.id === second.id)?.passDepthSeconds).toBeCloseTo(
            jumpClock - hardware.zeroFrame / hardware.sampleRate + hardware.latencySeconds,
            10
        );
        expectProjectProjection();
    });
    it('stages a joined audio recording pass when a follow-action jump supersedes a sounded pending seam', async () => {
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
        startPlayheadScheduler();
        await tick(0.01);
        expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);

        const recordStartBeat = playheadClockRef.beat;
        expect(recordStartBeat).toBeCloseTo(11.82, 10);
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
        hardware.followJump = 10;
        hardware.now = 51.15;
        await tick(0.01);
        hardware.followJump = null;
        hardware.now = 51.35;
        await stopPlayback();

        const firstPass = lane().takes.find((take) => take.sourceOffsetBeats === 0)!;
        expect(firstPass).toBeDefined();
        expect(firstPass.startBeat).toBeCloseTo(recordStartBeat, 10);
        expect(firstPass.endBeat).toBeCloseTo(12, 10);
        const offsets = lane()
            .takes.map((take) => take.sourceOffsetBeats)
            .sort((left, right) => (left ?? 0) - (right ?? 0));
        expect(offsets).toHaveLength(3);
        expect(offsets[0]).toBeCloseTo(0, 10);
        expect(offsets[1]).toBeCloseTo(12 - recordStartBeat, 10);
        expect(offsets[2]).toBeCloseTo(12 - recordStartBeat + 0.12, 10);
        const clip = recordedClips()[0]!;
        expect(clip.startBeat).toBeCloseTo(8, 10);
        const mediaOrigin = clip.startBeat - (clip.audioOffsetBeats ?? 0);
        expect(mediaOrigin).toBeCloseTo(recordStartBeat - hardware.latencySeconds * 2, 10);
        expectProjectProjection();
    });
    it('stages a joined audio recording pass on its old loop bounds when a loop edit lands after a sounded pending seam', async () => {
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
        startPlayheadScheduler();
        await tick(0.01);
        expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);

        const recordStartBeat = playheadClockRef.beat;
        expect(recordStartBeat).toBeCloseTo(11.82, 10);
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
        hardware.now = 51.15;
        await executeAppAction({ type: 'setLoopRegion', payload: { startBeat: 14, endBeat: 18 } }, { skipUndo: true });
        await tick(0.01);
        hardware.now = 51.35;
        await stopPlayback();

        const firstPass = lane().takes.find((take) => take.sourceOffsetBeats === 0)!;
        expect(firstPass).toBeDefined();
        expect(firstPass.startBeat).toBeCloseTo(recordStartBeat, 10);
        expect(firstPass.endBeat).toBeCloseTo(12, 10);
        expectProjectProjection();
    });
});
