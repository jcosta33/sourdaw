import { applyChanges, clone, free, getChanges, load, save, toJS } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { createEventBus } from '#/infra/events/createEventBus';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { macroStore, undoHistoryStore } from '#/modules/Command/stores';
import {
    executeAppAction,
    redo,
    setActionHistoryMetadataPort,
    syncActionReplayMetadata,
    undo,
} from '#/modules/Command/useCases';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import {
    clearActionHistory,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    recordActionHistoryEntries,
    recordActionHistoryEntry,
} from '#/modules/CrdtDocument/useCases';
import { defaultElasticAudioState, elasticAudioStore } from '#/modules/ElasticAudio/stores';
import { tempoMapStore, transportStore, type TempoMapStoreState } from '#/modules/Transport/stores';
import { type ConfirmPayload, type NotifyPayload, type PromptPayload } from '#/utils/Notification/notificationEventBus';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import {
    closeWarpActionProject,
    openWarpActionProject,
    WARP_AUDIO_CLIP_ID,
} from '../../../__tests__/warpActionProject';
import { getAudioWaveformOccurrences } from '../../../presentations/renderers/audioWaveformSpan';
import { trackStore } from '../../../stores/trackStore';
import { getStoredWarpState, getWarpState, setWarpState } from '../../../stores/warpStates';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { addManualWarpMarker } from '../../../useCases/warp/addManualWarpMarker';

type TempoChange = TempoMapStoreState['changes'][number];

const clipId = WARP_AUDIO_CLIP_ID;
type Root = { warpStates?: { states: Record<string, unknown> }; actionHistory?: { entries: unknown[] } };
let unsubscribe: () => void;

function sampleInterval(viewportStartBeat: number, viewportEndBeat: number): number[][] {
    return getAudioWaveformOccurrences({
        clip: {
            id: clipId,
            name: 'Warped audio',
            type: 'audio',
            startBeat: 0,
            endBeat: 8,
            color: '',
            muted: false,
            midiNotes: [],
            fadeInBeats: 0,
            fadeOutBeats: 0,
            warp: getWarpState(clipId),
        },
        model: {
            dataDirty: true,
            tracks: [],
            selectedTrackId: null,
            selectedClipId: null,
            selectedClipIds: [],
            playheadPosition: 0,
            viewportStartBeat,
            viewportEndBeat,
            beatsPerPixel: 0.01,
            pixelsPerBeat: 100,
            trackHeight: 80,
            scrollY: 0,
            tempo: 120,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
        },
        sampleRate: 48_000,
        bufferLength: 96_000,
        maxBins: 100,
    }).map(({ span }) => [span.startSample, span.endSample]);
}

beforeEach(() => {
    openWarpActionProject();
    registerProjectSlotProjections();
    setActionHistoryMetadataPort({
        record: recordActionHistoryEntry,
        recordBatch: recordActionHistoryEntries,
        markReverted: markActionHistoryEntryReverted,
        clear: clearActionHistory,
    });
    clearActionHistory();
    unsubscribe = actionHistoryStore.subscribe((state) => syncActionReplayMetadata(state?.entries ?? []));
    injectDependencies(notifyUser, {
        eventBus: createEventBus<{
            'ui.notify': NotifyPayload;
            'ui.confirm': ConfirmPayload;
            'ui.prompt': PromptPayload;
        }>(),
    });
    elasticAudioStore.set({ ...defaultElasticAudioState, openClipId: clipId });
});
afterEach(() => {
    unsubscribe();
    elasticAudioStore.set(defaultElasticAudioState);
    tempoMapStore.trySet({ changes: [] });
    closeWarpActionProject();
});

describe('registered elastic marker operations', () => {
    it('adds one marker with one durable history entry and restores its identity through undo and redo', async () => {
        await executeAppAction({ type: 'elasticAddMarker', payload: { clipId, localBeat: 1.5 } });
        flushAutomergeStorageWrites();
        const state = structuredClone(getWarpState(clipId));
        expect(state.markers).toEqual([
            { id: expect.any(String), originalBeat: 1.5, warpedBeat: 1.5, origin: 'user', locked: false },
        ]);
        expect(getCrdtDoc<Root>('root')?.warpStates?.states[clipId]).toEqual(state);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(getCrdtDoc<Root>('root')?.actionHistory?.entries).toHaveLength(1);
        await undo();
        expect(getStoredWarpState(clipId)).toBeUndefined();
        await redo();
        expect(getWarpState(clipId)).toEqual(state);
    });
    const insertions = [
        {
            route: 'registered action',
            add: (beat: number) => executeAppAction({ type: 'elasticAddMarker', payload: { clipId, localBeat: beat } }),
        },
        {
            route: 'editor owner operation',
            add: (beat: number) => addManualWarpMarker({ clipId, beat }),
        },
    ];

    it.each(insertions)('inserts on the existing warp segment through the $route', async ({ add }) => {
        const bent = {
            id: 'existing-bent-marker',
            originalBeat: 2,
            warpedBeat: 4,
            origin: 'transient-auto' as const,
            confidence: 0.83,
            locked: true,
        };
        const right = {
            id: 'right-bent-marker',
            originalBeat: 6,
            warpedBeat: 8,
            origin: 'user' as const,
            locked: false,
        };
        const before = {
            enabled: true,
            markers: [bent, right],
            stretchMode: 'phase-vocoder' as const,
            originalTempo: 120,
        };
        setWarpState(clipId, before);
        flushAutomergeStorageWrites();
        expect(getCrdtDoc<Root>('root')?.warpStates?.states[clipId]).toEqual(before);

        await add(6);
        flushAutomergeStorageWrites();
        const actual = getWarpState(clipId);
        const added = actual.markers[1];
        expect(added).toEqual({
            id: expect.any(String),
            originalBeat: 4,
            warpedBeat: 6,
            origin: 'user',
            locked: false,
        });
        expect(added?.id).not.toBe(bent.id);
        const expected = { ...before, markers: [bent, added, right] };
        expect(actual).toEqual(expected);
        expect(getCrdtDoc<Root>('root')?.warpStates?.states[clipId]).toEqual(expected);

        await undo();
        expect(getWarpState(clipId)).toEqual(before);

        await redo();
        expect(getWarpState(clipId)).toEqual(expected);
    });

    it.each(insertions)('leaves a near-collision and Undo history unchanged through the $route', async ({ add }) => {
        const before = {
            enabled: true,
            markers: [
                { id: 'left', originalBeat: 1, warpedBeat: 2 },
                { id: 'nearby', originalBeat: 1 + 1.5e-9, warpedBeat: 8 },
                { id: 'right', originalBeat: 3, warpedBeat: 12 },
            ],
            stretchMode: 'repitch' as const,
            originalTempo: 120,
        };
        setWarpState(clipId, before);
        flushAutomergeStorageWrites();
        const rootBefore = structuredClone(getCrdtDoc<Root>('root')?.warpStates);
        const projectedBefore = structuredClone(getWarpState(clipId));
        const historyBefore = structuredClone(undoHistoryStore.value);
        const durableHistoryBefore = structuredClone(getCrdtDoc<Root>('root')?.actionHistory);

        await add(7);
        flushAutomergeStorageWrites();

        expect(getWarpState(clipId)).toEqual(projectedBefore);
        expect(getCrdtDoc<Root>('root')?.warpStates).toEqual(rootBefore);
        expect(undoHistoryStore.value).toEqual(historyBefore);
        expect(getCrdtDoc<Root>('root')?.actionHistory).toEqual(durableHistoryBefore);
    });

    it.each([
        {
            name: 'a simplified stored marker would become a bend',
            markers: [
                { id: 'left', originalBeat: 0, warpedBeat: 0 },
                { id: 'simplified', originalBeat: 1, warpedBeat: 2 + 8e-13 },
                { id: 'right', originalBeat: 2, warpedBeat: 4 },
            ],
            hoverBeat: 2.5,
            start: 2,
            end: 3,
            samples: [24_000, 36_000],
        },
        {
            name: 'an interior pin would become a bend after rounding',
            markers: [
                { id: 'left', originalBeat: 0, warpedBeat: 0 },
                { id: 'right', originalBeat: 2, warpedBeat: 3 },
            ],
            hoverBeat: 2.99999999,
            start: 4.5,
            end: 5.25,
            samples: [72_000, 84_000],
        },
    ])('preserves the waveform sample boundary when $name', async ({ markers, hoverBeat, start, end, samples }) => {
        setWarpState(clipId, {
            enabled: true,
            markers,
            stretchMode: 'repitch',
            originalTempo: 120,
        });
        flushAutomergeStorageWrites();

        const projectedBefore = structuredClone(getWarpState(clipId));
        const rootBefore = structuredClone(getCrdtDoc<Root>('root')?.warpStates);
        const historyBefore = structuredClone(undoHistoryStore.value);
        const durableHistoryBefore = structuredClone(getCrdtDoc<Root>('root')?.actionHistory);
        expect(sampleInterval(start, end)).toEqual([samples]);

        await executeAppAction({ type: 'elasticAddMarker', payload: { clipId, localBeat: hoverBeat } });
        flushAutomergeStorageWrites();

        expect(sampleInterval(start, end)).toEqual([samples]);
        expect(getWarpState(clipId)).toEqual(projectedBefore);
        expect(getCrdtDoc<Root>('root')?.warpStates).toEqual(rootBefore);
        expect(undoHistoryStore.value).toEqual(historyBefore);
        expect(getCrdtDoc<Root>('root')?.actionHistory).toEqual(durableHistoryBefore);
    });

    it.each(insertions)('keeps the exterior marker and earlier waveform span through the $route', async ({ add }) => {
        setWarpState(clipId, {
            enabled: true,
            markers: [
                { id: 'left', originalBeat: 0, warpedBeat: 0 },
                { id: 'right', originalBeat: 2, warpedBeat: 3 },
            ],
            stretchMode: 'repitch',
            originalTempo: 120,
        });
        flushAutomergeStorageWrites();
        const before = structuredClone(getWarpState(clipId));
        expect(sampleInterval(1.5, 2.25)).toEqual([[24_000, 36_000]]);

        await add(7);
        flushAutomergeStorageWrites();

        const after = structuredClone(getWarpState(clipId));
        expect(after).toEqual({
            ...before,
            markers: [
                ...before.markers,
                { id: expect.any(String), originalBeat: 7, warpedBeat: 7, origin: 'user', locked: false },
            ],
        });
        expect(sampleInterval(1.5, 2.25)).toEqual([[24_000, 36_000]]);
        await undo();
        expect(getWarpState(clipId)).toEqual(before);
        await redo();
        expect(getWarpState(clipId)).toEqual(after);
    });

    it('keeps legacy forward macro input while undo and redo carry the created identity', async () => {
        macroStore.set({ macros: [], recording: true, currentRecording: [] });
        const action = { type: 'elasticAddMarker' as const, payload: { clipId, localBeat: 2 } };
        await executeAppAction(action);
        const first = getWarpState(clipId).markers[0];
        expect(macroStore.value?.currentRecording).toEqual([action]);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        await undo();
        await redo();
        expect(getWarpState(clipId).markers[0]).toEqual(first);
        await executeAppAction(action);
        expect(getWarpState(clipId).markers[1]?.id).not.toBe(first?.id);
    });
    it('round trips the edited raw document through save and load', async () => {
        const initial = getCrdtDoc<Root>('root');
        if (!initial) {
            throw new Error('Missing project document');
        }
        const peer = clone(initial, { actor: 'bbbbbbbbbbbbbbbb' });
        await executeAppAction({ type: 'elasticAddMarker', payload: { clipId, localBeat: 2 } });
        flushAutomergeStorageWrites();
        const root = getCrdtDoc<Root>('root');
        if (!root) {
            throw new Error('Missing project document');
        }
        const changes = getChanges(initial, root);
        const [merged] = applyChanges(peer, changes);
        expect(toJS(merged)).toEqual(toJS(root));
        const copy = clone(root);
        const reopened = load<Root>(save(copy));
        try {
            expect(toJS(reopened)).toEqual(toJS(root));
            expect(reopened.warpStates?.states[clipId]).toEqual(getWarpState(clipId));
        } finally {
            free(reopened);
            free(copy);
            free(merged);
        }
    });
    it('retains singleton admission and replays two edits one at a time', async () => {
        expect(getArrangementHandlers().elasticAddMarker.batchExecution).toBe('singleton');
        await executeAppAction({ type: 'elasticAddMarker', payload: { clipId, localBeat: 1 } });
        const first = structuredClone(getWarpState(clipId));
        await executeAppAction({ type: 'elasticAddMarker', payload: { clipId, localBeat: 2 } });
        const second = structuredClone(getWarpState(clipId));
        await undo();
        expect(getWarpState(clipId)).toEqual(first);
        await undo();
        expect(getStoredWarpState(clipId)).toBeUndefined();
        await redo();
        expect(getWarpState(clipId)).toEqual(first);
        await redo();
        expect(getWarpState(clipId)).toEqual(second);
    });
    it('keeps descriptions separate when the same action object is dispatched twice', async () => {
        const action = { type: 'elasticAddMarker' as const, payload: { clipId, localBeat: 1 } };
        await Promise.all([executeAppAction(action), executeAppAction(action)]);
        const after = structuredClone(getWarpState(clipId));
        expect(after.markers).toHaveLength(2);
        expect(new Set(after.markers.map((marker) => marker.id)).size).toBe(2);
        await undo();
        expect(getWarpState(clipId).markers).toHaveLength(1);
        await undo();
        expect(getStoredWarpState(clipId)).toBeUndefined();
        await redo();
        await redo();
        expect(getWarpState(clipId)).toEqual(after);
    });
    it('keeps a divergent fixture warp edit when undo is attempted', async () => {
        await executeAppAction({ type: 'elasticAddMarker', payload: { clipId, localBeat: 1 } });
        const divergent = { ...getWarpState(clipId), originalTempo: 135 };
        setWarpState(clipId, divergent);
        await undo();
        expect(getWarpState(clipId)).toEqual(divergent);
    });
    it('isolates same-ID markers and restores exact state across lock and removal', async () => {
        const trackState = trackStore.value;
        if (!trackState) {
            throw new Error('Missing track state');
        }
        const otherClip = ClipDummy.create({ id: 'other-clip', startBeat: 0, endBeat: 8 });
        trackStore.set({
            ...trackState,
            tracks: trackState.tracks.map((track) => ({ ...track, clips: [...track.clips, otherClip] })),
        });
        const marker = { id: 'shared', originalBeat: 1, warpedBeat: 1, origin: 'user' as const, locked: false };
        const second = { id: 'second', originalBeat: 2, warpedBeat: 2.5, origin: 'user' as const, locked: true };
        const before = { ...getWarpState(clipId), enabled: true, originalTempo: 120, markers: [marker, second] };
        const other = { ...before, markers: [marker] };
        setWarpState(clipId, before);
        setWarpState('other-clip', other);
        await executeAppAction({ type: 'elasticToggleMarkerLock', payload: { markerId: 'shared' } });
        const locked = { ...before, markers: [{ ...marker, locked: true }, second] };
        expect(getWarpState(clipId)).toEqual(locked);
        expect(getWarpState('other-clip')).toEqual(other);
        await undo();
        expect(getWarpState(clipId)).toEqual(before);
        await redo();
        expect(getWarpState(clipId)).toEqual(locked);
        await executeAppAction({ type: 'elasticToggleMarkerLock', payload: { markerId: 'second' } });
        expect(getWarpState(clipId)).toEqual({ ...locked, markers: [locked.markers[0], { ...second, locked: false }] });
        await undo();
        expect(getWarpState(clipId)).toEqual(locked);
        await executeAppAction({ type: 'elasticRemoveMarker', payload: { markerId: 'shared' } });
        expect(getWarpState(clipId)).toEqual({ ...locked, markers: [second] });
        expect(getWarpState('other-clip')).toEqual(other);
        await undo();
        expect(getWarpState(clipId)).toEqual(locked);
        expect(getWarpState('other-clip')).toEqual(other);
    });
    it('does nothing for missing markers or an editor without an open clip', async () => {
        await executeAppAction({ type: 'elasticRemoveMarker', payload: { markerId: 'missing' } });
        await executeAppAction({ type: 'elasticToggleMarkerLock', payload: { markerId: 'missing' } });
        expect(getStoredWarpState(clipId)).toBeUndefined();
        const existing = {
            ...getWarpState(clipId),
            markers: [{ id: 'present', originalBeat: 1, warpedBeat: 1, locked: false }],
        };
        setWarpState(clipId, existing);
        elasticAudioStore.set(defaultElasticAudioState);
        await executeAppAction({ type: 'elasticRemoveMarker', payload: { markerId: 'present' } });
        await executeAppAction({ type: 'elasticToggleMarkerLock', payload: { markerId: 'present' } });
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(getWarpState(clipId)).toEqual(existing);
    });
    it('refuses an add after the clip is deleted', async () => {
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        await expect(
            executeAppAction({ type: 'elasticAddMarker', payload: { clipId, localBeat: 1 } })
        ).rejects.toThrow();
        expect(getStoredWarpState(clipId)).toBeUndefined();
    });

    function placeClipAtBeat(startBeat: number, changes: TempoChange[]): void {
        const trackState = trackStore.value;
        if (!trackState) {
            throw new Error('Missing track state');
        }
        trackStore.set({
            ...trackState,
            tracks: trackState.tracks.map((track) => ({
                ...track,
                clips: track.clips.map((clip) =>
                    clip.id === clipId ? { ...clip, startBeat, endBeat: startBeat + 8 } : clip
                ),
            })),
        });
        transportStore.hydrate();
        tempoMapStore.trySet({ changes });
    }

    it.each([
        {
            route: 'elasticAddMarker',
            add: (beat: number) => executeAppAction({ type: 'elasticAddMarker', payload: { clipId, localBeat: beat } }),
        },
        {
            route: 'addManualWarpMarker',
            add: (beat: number) => addManualWarpMarker({ clipId, beat }),
        },
    ])('stamps the stepped clip-start tempo on first marker add via $route and preserves it', async ({ add }) => {
        placeClipAtBeat(4, [
            { id: 'base', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'half', beat: 4, tempo: 60, curve: 'instant' },
        ]);

        await add(1);
        expect(getWarpState(clipId).originalTempo).toBe(60);

        await add(2);
        expect(getWarpState(clipId).originalTempo).toBe(60);
    });

    it('restores absent warp state on undo after first stepped-tempo elasticAddMarker', async () => {
        placeClipAtBeat(4, [
            { id: 'base', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'half', beat: 4, tempo: 60, curve: 'instant' },
        ]);

        await executeAppAction({ type: 'elasticAddMarker', payload: { clipId, localBeat: 1 } });
        await executeAppAction({ type: 'elasticAddMarker', payload: { clipId, localBeat: 2 } });
        await undo();
        expect(getWarpState(clipId).originalTempo).toBe(60);
        await undo();
        expect(getStoredWarpState(clipId)).toBeUndefined();
    });

    it.each([
        {
            route: 'elasticAddMarker',
            add: (beat: number) => executeAppAction({ type: 'elasticAddMarker', payload: { clipId, localBeat: beat } }),
        },
        {
            route: 'addManualWarpMarker',
            add: (beat: number) => addManualWarpMarker({ clipId, beat }),
        },
    ])('stamps the linear-ramp clip-start tempo on first marker add via $route', async ({ add }) => {
        placeClipAtBeat(2, [
            { id: 'start', beat: 0, tempo: 60, curve: 'linear' },
            { id: 'end', beat: 4, tempo: 120, curve: 'instant' },
        ]);

        await add(1);
        expect(getWarpState(clipId).originalTempo).toBe(90);
    });

    it.each([
        {
            route: 'elasticAddMarker',
            add: (beat: number) => executeAppAction({ type: 'elasticAddMarker', payload: { clipId, localBeat: beat } }),
        },
        {
            route: 'addManualWarpMarker',
            add: (beat: number) => addManualWarpMarker({ clipId, beat }),
        },
    ])('leaves originalTempo null on a legacy clip with existing markers via $route', async ({ add }) => {
        placeClipAtBeat(4, [
            { id: 'base', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'half', beat: 4, tempo: 60, curve: 'instant' },
        ]);
        const existing = {
            enabled: true,
            stretchMode: 'phase-vocoder' as const,
            originalTempo: null,
            markers: [{ id: 'legacy', originalBeat: 1, warpedBeat: 1, origin: 'user' as const, locked: false }],
        };
        setWarpState(clipId, existing);

        await add(2);
        expect(getWarpState(clipId).originalTempo).toBeNull();
        expect(getWarpState(clipId).markers).toHaveLength(2);
    });
});
