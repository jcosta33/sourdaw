import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { automationStore } from '#/modules/Automation/stores';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Clip } from '../../../models/Track';
import { setAllEnvelopes } from '../../../stores/gainEnvelopeStore';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { warpStates } from '../../../stores/warpStates';
import { duplicateSelectedClipsForward } from '../../../useCases/clip/duplicateSelectedClipsForward';
import { projectClipAction } from '../../../useCases/clipEditing/projectClipAction';
import { projectClipReplayPrefix } from '../../../useCases/clipEditing/projectClipReplayPrefix';
import { readLocatedClipName } from '../../../useCases/clipEditing/ShiftedOwnerState';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

// `undo()` reports a refused inverse through `notifyUser`; the desktop
// notification bus does not exist in this environment.
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

function clipOnTrack() {
    return trackStore.value?.tracks[0]?.clips ?? [];
}

function clipNames(): string[] {
    return clipOnTrack().map((clip) => clip.name);
}

function seedTrack(clips: Clip[]): void {
    trackStore.set({
        tracks: [TrackDummy.create({ id: 'track-1', kind: 'audio', clips })],
        selectedTrackId: 'track-1',
        ghostClips: [],
    });
}

/** The copy names for successive duplicates of a base, with the first keeping today's exact name. */
function expectedCopyNames(base: string, count: number): string[] {
    return Array.from({ length: count }, (_, index) =>
        index === 0 ? `${base} (copy)` : `${base} (copy ${index + 1})`
    );
}

/** Everything naming must not touch: the clip's content and non-placement fields. */
function clipWithoutNameAndPlacement(clip: Clip) {
    const { id: _id, name: _name, startBeat: _startBeat, endBeat: _endBeat, ...rest } = clip;
    return rest;
}

describe('duplicate clip name integration', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('duplicate clip names integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        automationStore.set({ lanes: [] });
        setAllEnvelopes({});
        takeLaneStore.set({ lanes: [] });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        automationStore.set({ lanes: [] });
        setAllEnvelopes({});
        takeLaneStore.set({ lanes: [] });
        warpStates.clear();
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('bounds seven duplicateClip actions on the newest copy into base, copy, copy 2 …', async () => {
        const source = ClipDummy.create({ id: 'source', trackId: 'track-1', name: 'Take', startBeat: 0, endBeat: 4 });
        seedTrack([source]);
        const sourceSnapshot = structuredClone(source);
        let sourceId = 'source';

        for (let step = 1; step <= 7; step += 1) {
            await executeAppAction({ type: 'duplicateClip', payload: { clipId: sourceId } }, { source: 'manual' });
            const copies = clipOnTrack().slice(1);
            expect(copies).toHaveLength(step);

            const copy = copies.at(-1)!;
            expect(copy.name).toBe(step === 1 ? 'Take (copy)' : `Take (copy ${step})`);
            expect(copy.startBeat).toBe(step * 4);
            expect(copy.endBeat).toBe(step * 4 + 4);
            expect(clipWithoutNameAndPlacement(copy)).toEqual(clipWithoutNameAndPlacement(source));
            expect(clipNames()).toEqual(['Take', ...expectedCopyNames('Take', step)]);
            // Earlier copies keep the names they were given; naming a new copy rewrites nothing.
            expect(clipOnTrack()[0]).toEqual(sourceSnapshot);
            sourceId = copy.id;
        }

        expect(clipNames()).toEqual(['Take', ...expectedCopyNames('Take', 7)]);
        expect(clipNames().some((name) => name.includes(' (copy) ('))).toBe(false);
    });

    it('bounds seven duplicateClipAt actions and collapses a legacy source chain without rewriting it', async () => {
        const source = ClipDummy.create({
            id: 'source',
            trackId: 'track-1',
            name: 'Take (copy) (copy)',
            startBeat: 0,
            endBeat: 4,
        });
        seedTrack([source]);
        const sourceSnapshot = structuredClone(source);
        let sourceId = 'source';

        for (let step = 1; step <= 7; step += 1) {
            const copyId = `copy-${String(step)}`;
            await executeAppAction(
                {
                    type: 'duplicateClipAt',
                    payload: {
                        clipId: sourceId,
                        targetClipId: copyId,
                        destinationTrackId: 'track-1',
                        startBeat: step * 4,
                    },
                },
                { source: 'manual' }
            );

            const copy = clipOnTrack().find((clip) => clip.id === copyId)!;
            expect(copy.name).toBe(step === 1 ? 'Take (copy)' : `Take (copy ${step})`);
            expect(copy.startBeat).toBe(step * 4);
            expect(copy.endBeat).toBe(step * 4 + 4);
            expect(clipWithoutNameAndPlacement(copy)).toEqual(clipWithoutNameAndPlacement(source));
            expect(clipNames()).toEqual(['Take (copy) (copy)', ...expectedCopyNames('Take', step)]);
            sourceId = copy.id;
        }

        expect(clipNames()).toEqual(['Take (copy) (copy)', ...expectedCopyNames('Take', 7)]);
        expect(clipOnTrack()[0]).toEqual(sourceSnapshot);
        expect(
            clipNames()
                .slice(1)
                .some((name) => name.includes(' (copy) ('))
        ).toBe(false);
    });

    it('duplicates an eight-clip selection batch with unique bounded names that survive undo, redo and projection', async () => {
        const names = [
            'Take',
            'Take',
            'Take (copy)',
            'Take (copy 2)',
            'Take (copy) (copy)',
            'Take (copy 2) (copy 9)',
            'Vocal (copy)',
            'Vocal (copy)',
        ];
        const clips = names.map((name, index) =>
            ClipDummy.create({
                id: `clip-${String(index + 1)}`,
                trackId: 'track-1',
                name,
                startBeat: index * 4,
                endBeat: index * 4 + 4,
            })
        );
        seedTrack(clips);
        const originalIds = new Set(clips.map((clip) => clip.id));
        const originalClips = structuredClone(clipOnTrack());
        const initialTracks = structuredClone(trackStore.value!.tracks);

        expect(await duplicateSelectedClipsForward([...clips.map((clip) => clip.id)].reverse())).toBe(true);
        flushAutomergeStorageWrites();

        const allClips = clipOnTrack();
        expect(allClips).toHaveLength(16);
        expect(allClips.filter((clip) => originalIds.has(clip.id))).toEqual(originalClips);
        const copies = allClips.filter((clip) => !originalIds.has(clip.id));
        expect(copies.map((clip) => clip.name)).toEqual([
            'Take (copy 3)',
            'Take (copy 4)',
            'Take (copy 5)',
            'Take (copy 6)',
            'Take (copy 7)',
            'Take (copy 8)',
            'Vocal (copy 2)',
            'Vocal (copy 3)',
        ]);
        expect(new Set(copies.map((clip) => clip.name)).size).toBe(8);
        for (const copy of copies) {
            expect(allClips.filter((clip) => clip.name === copy.name)).toHaveLength(1);
            expect(copy.name.includes(' (copy) (')).toBe(false);
        }
        for (const [index, copy] of copies.entries()) {
            expect(copy.startBeat).toBe(clips[index]!.startBeat + 32);
            expect(copy.endBeat).toBe(clips[index]!.endBeat + 32);
            expect(clipWithoutNameAndPlacement(copy)).toEqual(clipWithoutNameAndPlacement(clips[index]!));
        }

        const liveNamesById = new Map(allClips.map((clip) => [clip.id, clip.name]));
        const historyActions = undoHistoryStore.value!.past.flatMap((entry) =>
            entry.kind === 'action' && entry.action.type === 'duplicateClipAt' ? [entry.redoAction ?? entry.action] : []
        );
        expect(historyActions).toHaveLength(8);
        const projected = projectClipReplayPrefix(historyActions, {
            tracks: initialTracks,
            takeLanes: [],
            automationLanes: [],
            clock: { tempo: 120, changes: [] },
        });
        expect(projected).not.toBeNull();
        expect(new Map(projected!.clips.map((owner) => [owner.clip.id, readLocatedClipName(owner.clip)]))).toEqual(
            liveNamesById
        );

        await undo();
        expect(clipNames()).toEqual(names);
        await redo();
        expect(new Map(clipOnTrack().map((clip) => [clip.id, clip.name]))).toEqual(liveNamesById);
    });

    it('records the bounded unique copy name in the removal history label', async () => {
        const source = ClipDummy.create({ id: 'source', trackId: 'track-1', name: 'Take', startBeat: 0, endBeat: 4 });
        seedTrack([source]);

        await executeAppAction({ type: 'duplicateClip', payload: { clipId: 'source' } }, { source: 'manual' });
        await executeAppAction({ type: 'duplicateClip', payload: { clipId: 'source' } }, { source: 'manual' });
        const copy = clipOnTrack().find((clip) => clip.name === 'Take (copy 2)');
        expect(copy).toBeDefined();
        flushAutomergeStorageWrites();

        await executeAppAction(
            { type: 'removeClip', payload: { clipId: copy!.id, ripple: false } },
            { source: 'manual' }
        );

        expect(undoHistoryStore.value?.past.at(-1)?.label).toBe('Remove clip "Take (copy 2)"');
    });

    it('keeps inactive-alternative names in a two-action replay after the first duplicate adds its copy', async () => {
        const sourceA = ClipDummy.create({ id: 'a', trackId: 'track-1', name: 'Take', startBeat: 0, endBeat: 4 });
        const sourceB = ClipDummy.create({ id: 'b', trackId: 'track-1', name: 'Take', startBeat: 4, endBeat: 8 });
        const inactiveAlternativeClip = ClipDummy.create({
            id: 'alternative-copy',
            trackId: 'track-1',
            name: 'Take (copy)',
            startBeat: 0,
            endBeat: 4,
        });
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    kind: 'audio',
                    clips: [sourceA, sourceB],
                    activeAlternativeId: 'alt-1',
                    alternatives: [
                        { id: 'alt-1', name: 'Alternative 1', clips: [] },
                        { id: 'alt-2', name: 'Alternative 2', clips: [inactiveAlternativeClip] },
                    ],
                }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        const initialTracks = structuredClone(trackStore.value!.tracks);
        const actions = [
            {
                type: 'duplicateClipAt' as const,
                payload: { clipId: 'a', destinationTrackId: 'track-1', startBeat: 8, targetClipId: 'copy-a' },
            },
            {
                type: 'duplicateClipAt' as const,
                payload: { clipId: 'b', destinationTrackId: 'track-1', startBeat: 12, targetClipId: 'copy-b' },
            },
        ];

        const result = await executeAppActionBatch(actions, {
            groupId: 'duplicate-inactive-alternative',
            groupLabel: 'Duplicate 2 clips forward',
            source: 'manual',
        });
        expect(result.status, result.status === 'rejected' ? result.reason : undefined).toBe('committed');
        flushAutomergeStorageWrites();

        const liveNames = ['copy-a', 'copy-b'].map((clipId) => clipOnTrack().find((clip) => clip.id === clipId)?.name);
        expect(liveNames).toEqual(['Take (copy 2)', 'Take (copy 3)']);

        const projected = projectClipReplayPrefix(actions, {
            tracks: initialTracks,
            takeLanes: [],
            automationLanes: [],
            clock: { tempo: 120, changes: [] },
        });
        expect(projected).not.toBeNull();
        const projectedNames = ['copy-a', 'copy-b'].map((clipId) => {
            const owner = projected!.clips.find((candidate) => candidate.clip.id === clipId);
            return owner ? readLocatedClipName(owner.clip) : null;
        });
        expect(projectedNames).toEqual(liveNames);
    });

    it('avoids names held by another track and by an inactive alternative', async () => {
        const source = ClipDummy.create({ id: 'source', trackId: 'track-1', name: 'Take', startBeat: 0, endBeat: 4 });
        const otherTrackClip = ClipDummy.create({
            id: 'other-track-copy',
            trackId: 'track-2',
            name: 'Take (copy)',
            startBeat: 0,
            endBeat: 4,
        });
        const inactiveAlternativeClip = ClipDummy.create({
            id: 'alternative-copy',
            trackId: 'track-1',
            name: 'Take (copy 2)',
            startBeat: 0,
            endBeat: 4,
        });
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    kind: 'audio',
                    clips: [source],
                    activeAlternativeId: 'alt-1',
                    alternatives: [
                        { id: 'alt-1', name: 'Alternative 1', clips: [] },
                        { id: 'alt-2', name: 'Alternative 2', clips: [inactiveAlternativeClip] },
                    ],
                }),
                TrackDummy.create({ id: 'track-2', kind: 'audio', clips: [otherTrackClip] }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        await executeAppAction({ type: 'duplicateClip', payload: { clipId: 'source' } }, { source: 'manual' });

        const copy = trackStore.value?.tracks[0]?.clips.find((clip) => clip.id !== 'source');
        expect(copy?.name).toBe('Take (copy 3)');
        expect(trackStore.value?.tracks[1]?.clips[0]?.name).toBe('Take (copy)');
        expect(trackStore.value?.tracks[0]?.alternatives[1]?.clips[0]?.name).toBe('Take (copy 2)');
    });

    it('projects the duplicate name from clip names and carried inactive-alternative names when the replay state has no track snapshot', () => {
        const source = ClipDummy.create({ id: 'source', trackId: 'track-1', name: 'Take', startBeat: 0, endBeat: 4 });
        const existingCopy = ClipDummy.create({
            id: 'existing-copy',
            trackId: 'track-1',
            name: 'Take (copy)',
            startBeat: 4,
            endBeat: 8,
        });
        const inactiveAlternativeClip = ClipDummy.create({
            id: 'alternative-copy',
            trackId: 'track-1',
            name: 'Take (copy 2)',
            startBeat: 8,
            endBeat: 12,
        });
        const tracks = [
            TrackDummy.create({
                id: 'track-1',
                kind: 'audio',
                clips: [source, existingCopy],
                activeAlternativeId: 'alt-1',
                alternatives: [
                    { id: 'alt-1', name: 'Alternative 1', clips: [] },
                    { id: 'alt-2', name: 'Alternative 2', clips: [inactiveAlternativeClip] },
                ],
            }),
        ];
        trackStore.set({ tracks, selectedTrackId: 'track-1', ghostClips: [] });
        const initial = projectClipReplayPrefix([], {
            tracks,
            takeLanes: [],
            automationLanes: [],
            clock: { tempo: 120, changes: [] },
        });
        if (!initial) {
            throw new Error('expected the fixture prefix to project');
        }

        const projected = projectClipAction(
            { ...initial, tracks: null },
            {
                type: 'duplicateClipAt',
                payload: {
                    clipId: 'source',
                    destinationTrackId: 'track-1',
                    startBeat: 4,
                    targetClipId: 'new-copy',
                },
            },
            ['track-1']
        );

        const newCopy = projected?.clips.find((owner) => owner.clip.id === 'new-copy');
        expect(newCopy ? readLocatedClipName(newCopy.clip) : null).toBe('Take (copy 3)');
    });
});
