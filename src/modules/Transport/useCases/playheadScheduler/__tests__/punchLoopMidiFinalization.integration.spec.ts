import '../../../__tests__/punchLoopCapturePlacementHardware';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { activeRecordingRef, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, redo, undo } from '#/modules/Command/useCases';
import { getCrdtDoc } from '#/modules/CrdtDocument/useCases';

import {
    fillPunchLoopCapturePorts,
    resetPunchLoopCapturePlacement,
    teardownPunchLoopCapturePlacement,
    hardware,
    TRACK_ID,
    advanceUntil,
    expectProjectProjection,
    type Project,
} from '../../../__tests__/punchLoopCapturePlacementHarness';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadPositionRef } from '../../../stores/playheadPositionRef';
import { transportStore } from '../../../stores/transportStore';
import { pausePlayback } from '../../transportControls/pausePlayback';
import { recordingLifecycle } from '../../transportControls/recordingLifecycle';
import { stopPlayback } from '../../transportControls/stopPlayback';
import { toggleRecording } from '../../transportControls/toggleRecording';
import { startPlayheadScheduler } from '../startPlayheadScheduler';

beforeEach(fillPunchLoopCapturePorts);

describe('punch audio capture loop placement', () => {
    beforeEach(resetPunchLoopCapturePlacement);

    afterEach(teardownPunchLoopCapturePlacement);

    it.each(['stop', 'pause'] as const)(
        'finalizes a manual MIDI %s on its between-tick receipt and keeps one undoable entry',
        async (ending) => {
            const midiId = 'manual-midi';
            await executeAppAction(
                { type: 'armTrack', payload: { trackId: TRACK_ID, armed: false } },
                { skipUndo: true }
            );
            await executeAppAction(
                { type: 'addTrack', payload: { id: midiId, kind: 'midi', name: 'Manual MIDI' } },
                { skipUndo: true }
            );
            await executeAppAction({ type: 'armTrack', payload: { trackId: midiId, armed: true } }, { skipUndo: true });
            hardware.now = 51;
            transportStore.set({ ...transportStore.value!, isPlaying: true, isLooping: false, playheadPosition: 10 });
            playheadPositionRef.current = 10;
            playheadClockRef.beat = 10;
            playheadClockRef.audioTimeSeconds = 51;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            startPlayheadScheduler();
            await advanceUntil(() => hardware.now >= 51.9375);
            expect(playheadPositionRef.current).toBeCloseTo(11.875, 10);
            hardware.now = 51.9625;
            if (ending === 'stop') {
                await stopPlayback();
            } else {
                pausePlayback();
                await recordingLifecycle.waitForClosing();
            }

            const clips = trackStore.value!.tracks.find((track) => track.id === midiId)!.clips;
            expect(clips).toHaveLength(1);
            expect(clips[0]!.startBeat).toBe(10);
            expect(clips[0]!.endBeat).toBeCloseTo(11.925, 10);
            const takes = takeLaneStore.value!.lanes.find((row) => row.trackId === midiId)!.takes;
            expect(takes).toHaveLength(1);
            expect(takes[0]!.endBeat).toBeCloseTo(11.925, 10);
            expect(hardware.starts).toBe(0);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expect(undoHistoryStore.value?.past[0]).toMatchObject({
                kind: 'action',
                action: { type: 'commitRecording' },
            });
            expectProjectProjection();
            await undo();
            expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual([]);
            await redo();
            expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual(clips);
            expectProjectProjection();
        }
    );
    it('finalizes a MIDI punch without an audio capture and keeps one undoable entry', async () => {
        const midiId = 'punch-midi';
        await executeAppAction({ type: 'armTrack', payload: { trackId: TRACK_ID, armed: false } }, { skipUndo: true });
        await executeAppAction(
            { type: 'addTrack', payload: { id: midiId, kind: 'midi', name: 'Punch MIDI' } },
            { skipUndo: true }
        );
        await executeAppAction({ type: 'armTrack', payload: { trackId: midiId, armed: true } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 11 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        transportStore.set({ ...transportStore.value!, isPlaying: true });
        startPlayheadScheduler();
        await advanceUntil(() => transportStore.value?.isRecording === true);
        await advanceUntil(() => transportStore.value?.isRecording === false);
        await recordingLifecycle.waitForCommits();
        flushAutomergeStorageWrites();
        const clips = trackStore.value!.tracks.find((track) => track.id === midiId)!.clips;
        expect(clips).toHaveLength(1);
        expect(clips[0]).toMatchObject({ type: 'midi', startBeat: 10, endBeat: 11 });
        expect(clips[0]).not.toHaveProperty('audioBufferId');
        expect(hardware.starts).toBe(0);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(undoHistoryStore.value?.past[0]).toMatchObject({ kind: 'action', action: { type: 'commitRecording' } });
        expect(getCrdtDoc<Project>('root')!.tracks.tracks).toEqual(trackStore.value!.tracks);
        expectProjectProjection();
        await undo();
        flushAutomergeStorageWrites();
        expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        await redo();
        flushAutomergeStorageWrites();
        expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual(clips);
        expect(getCrdtDoc<Project>('root')!.tracks.tracks).toEqual(trackStore.value!.tracks);
        expectProjectProjection();
    });
});
