import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    isValidAutomationTimeStateRestorePlan,
    prepareAutomationTimeOperation,
    prepareAutomationTimeStateRestore,
} from '#/modules/Automation/useCases';
import {
    clearHandlerRegistry,
    getHandlerMap,
    macroStore,
    registerHandlerMap,
    undoHistoryStore,
} from '#/modules/Command/stores';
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
    getCrdtDoc,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import {
    isValidMidiTimeStateRestorePlan,
    prepareMidiGlobalTimeTransaction,
    prepareMidiTimeStateRestore,
} from '#/modules/MIDI/useCases';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import {
    isValidTimelineMapStateRestorePlan,
    prepareTimelineMapStateRestore,
    prepareTimelineMapTimeOperation,
} from '#/modules/Transport/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { clipSelectionStore, defaultClipSelectionState } from '../../../stores/clipSelectionStore';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { defaultTimelineEditingState, timelineEditingStore } from '../../../stores/timelineEditingStore';
import { trackStore, type Track } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { setTimeOperationDependencies } from '../../../useCases/timeOperations/timeOperationDependencies';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};
type RootProjectDocument = { tracks?: unknown; midi?: unknown };

const NO_METADATA_PORT = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};
const BASE_CLIP_IDS = ['clip-audio', 'clip-neighbor', 'clip-locked'] as const;

let notifications: NotifyPayload[] = [];
let unsubscribeFromNotifications: () => void = () => undefined;

function commitInTransaction(write: () => void): void {
    const transaction = runWithAutomergeStorageTransaction(undefined, write);
    if (transaction.status !== 'returned') {
        throw transaction.error;
    }
    transaction.commit();
    flushAutomergeStorageWrites();
}

function writeTracks(tracks: Track[]): void {
    commitInTransaction(() => {
        trackStore.set({ tracks, selectedTrackId: tracks[0]?.id ?? null, ghostClips: [] });
    });
}

function mutateTracks(changeFn: (tracks: Track[]) => Track[]): void {
    writeTracks(changeFn(structuredClone(trackStore.value?.tracks ?? [])));
}

function patchTrack(trackId: string, patch: (track: Track) => Track): void {
    mutateTracks((tracks) => tracks.map((track) => (track.id === trackId ? patch(track) : track)));
}

function patchClip(trackId: string, clipId: string, patch: Partial<Track['clips'][number]>): void {
    patchTrack(trackId, (track) => ({
        ...track,
        clips: track.clips.map((clip) => (clip.id === clipId ? { ...clip, ...patch } : clip)),
    }));
}

function removeClipFromTrack(trackId: string, clipId: string): void {
    patchTrack(trackId, (track) => ({ ...track, clips: track.clips.filter((clip) => clip.id !== clipId) }));
}

function rawProjectSnapshot(): RootProjectDocument {
    const document = getCrdtDoc<RootProjectDocument>('root');
    if (!document) {
        throw new Error('Expected root CRDT document');
    }
    return structuredClone({ tracks: document.tracks, midi: document.midi });
}

function snapshotAll() {
    return {
        raw: rawProjectSnapshot(),
        tracks: structuredClone(trackStore.value),
        history: structuredClone(undoHistoryStore.value),
    };
}

function expectSnapshotUnchanged(before: ReturnType<typeof snapshotAll>): void {
    expect(rawProjectSnapshot()).toEqual(before.raw);
    expect(trackStore.value).toEqual(before.tracks);
    expect(undoHistoryStore.value).toEqual(before.history);
}

function seedBaseProject(): void {
    const audioClip = ClipDummy.create({
        id: 'clip-audio',
        trackId: 'track-audio',
        name: 'Audio Base',
        startBeat: 0,
        endBeat: 4,
    });
    const neighborClip = ClipDummy.create({
        id: 'clip-neighbor',
        trackId: 'track-audio',
        name: 'Neighbor',
        startBeat: 8,
        endBeat: 12,
    });
    const lockedClip = ClipDummy.create({
        id: 'clip-locked',
        trackId: 'track-audio',
        name: 'Locked',
        startBeat: 16,
        endBeat: 20,
        locked: true,
    });
    writeTracks([
        TrackDummy.create({
            id: 'track-audio',
            name: 'Audio',
            kind: 'audio',
            clips: [audioClip, neighborClip, lockedClip],
        }),
        TrackDummy.create({ id: 'track-dest', name: 'Destination', kind: 'audio', clips: [] }),
    ]);
    commitInTransaction(() => {
        takeLaneStore.set({ lanes: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        transportStore.set({ ...defaultTransportState, isPlaying: false, isRecording: false, tempo: 120 });
        tempoMapStore.set({ changes: [] });
    });
    timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
    clipSelectionStore.set(defaultClipSelectionState);
}

function pushConflictedTopEntry(side: 'past' | 'future'): void {
    const current = undoHistoryStore.value ?? { past: [], future: [] };
    const entry = {
        kind: 'action' as const,
        id: `${side}-conflicted-top`,
        label: `Stale top ${side}`,
        timestamp: 999,
        source: 'manual' as const,
        action: {
            type: 'renameClip' as const,
            payload: { clipId: 'clip-audio', name: 'New', expectedName: 'Never Matches' },
        },
        inverseAction: {
            type: 'renameClip' as const,
            payload: { clipId: 'clip-audio', name: 'Old', expectedName: 'Never Matches' },
        },
    };
    undoHistoryStore.set({
        past: side === 'past' ? [...current.past, entry] : current.past,
        future: side === 'future' ? [...current.future, entry] : current.future,
    });
}

describe('clip lifecycle conflict guards integration (#8414 slice 4g)', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        Container.clear();
        const bus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = bus.on('ui.notify', (payload) => {
            notifications.push(payload);
        });
        setNotificationEventBus(bus);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('clip lifecycle conflict guards integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(NO_METADATA_PORT);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        setTimeOperationDependencies({
            savedRestorePlanValidators: {
                automation: isValidAutomationTimeStateRestorePlan,
                midi: isValidMidiTimeStateRestorePlan,
                timelineMap: isValidTimelineMapStateRestorePlan,
            },
            prepareAutomationTimeOperation,
            prepareAutomationTimeStateRestore,
            prepareMidiGlobalTimeTransaction,
            prepareMidiTimeStateRestore,
            prepareTimelineMapTimeOperation,
            prepareTimelineMapStateRestore,
        });
        seedBaseProject();
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        unsubscribeFromNotifications();
        unsubscribeFromNotifications = () => undefined;
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    describe('addClip redo refusal', () => {
        it.each(['existing clip id', 'missing track', 'frozen track', 'ineligible vca track kind'] as const)(
            'refuses redo on %s without losing history or mutating state',
            async (label) => {
                await executeAppAction({
                    type: 'addClip',
                    payload: { trackId: 'track-dest', name: 'Created', startBeat: 0, endBeat: 4, type: 'audio' },
                });
                const createdId = trackStore.value!.tracks.find((t) => t.id === 'track-dest')!.clips[0]!.id;
                await undo();
                if (label === 'existing clip id') {
                    patchTrack('track-audio', (track) => ({
                        ...track,
                        clips: [
                            ...track.clips,
                            ClipDummy.create({ id: createdId, trackId: 'track-audio', startBeat: 24, endBeat: 28 }),
                        ],
                    }));
                } else if (label === 'missing track') {
                    mutateTracks((tracks) => tracks.filter((track) => track.id !== 'track-dest'));
                } else if (label === 'frozen track') {
                    patchTrack('track-dest', (track) => ({ ...track, frozen: true }));
                } else {
                    mutateCrdtDoc<{ tracks: { tracks: Array<{ id: string; kind: string }> } }>({
                        id: 'root',
                        changeFn: (doc) => {
                            const target = doc.tracks.tracks.find((track) => track.id === 'track-dest');
                            if (target) {
                                target.kind = 'vca';
                            }
                        },
                    });
                    trackStore.hydrate();
                }
                const before = snapshotAll();

                await redo();

                expectSnapshotUnchanged(before);
                expect(notifications.some((n) => n.level === 'warning')).toBe(true);
            }
        );
    });

    describe('removeClip and restoreClip refusal', () => {
        it('refuses undo on recreated clip or missing track, and refuses redo when edited, frozen, or deleted', async () => {
            await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-audio', ripple: false } });
            patchTrack('track-audio', (track) => ({
                ...track,
                clips: [
                    ...track.clips,
                    ClipDummy.create({
                        id: 'clip-audio',
                        trackId: 'track-audio',
                        name: 'Recreated',
                        startBeat: 0,
                        endBeat: 4,
                    }),
                ],
            }));
            const beforeUndoRecreated = snapshotAll();
            await undo();
            expectSnapshotUnchanged(beforeUndoRecreated);

            mutateTracks((tracks) => tracks.filter((track) => track.id !== 'track-audio'));
            const beforeUndoMissing = snapshotAll();
            await undo();
            expectSnapshotUnchanged(beforeUndoMissing);
            expect(notifications.some((n) => n.level === 'warning')).toBe(true);

            for (const diverge of [
                () => patchClip('track-audio', 'clip-audio', { name: 'Peer edit' }),
                () => patchTrack('track-audio', (track) => ({ ...track, frozen: true })),
                () => removeClipFromTrack('track-audio', 'clip-audio'),
            ]) {
                seedBaseProject();
                clearUndoHistory();
                await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-audio', ripple: false } });
                await undo();
                diverge();
                const beforeRedo = snapshotAll();
                await redo();
                expectSnapshotUnchanged(beforeRedo);
            }
        });
    });

    describe('restoreDrawnClip redo refusal', () => {
        it('refuses redo without partial writes when clip exists, track frozen/missing, or ripple neighbor diverged', async () => {
            removeClipFromTrack('track-audio', 'clip-locked');
            timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: true });
            await executeAppAction({
                type: 'drawClip',
                payload: {
                    trackId: 'track-audio',
                    startBeat: 4,
                    endBeat: 8,
                    name: 'Drawn',
                    type: 'audio',
                    ripple: true,
                },
            });
            const drawEntry = undoHistoryStore.value?.past.at(-1);
            if (drawEntry?.kind !== 'action' || drawEntry.redoAction?.type !== 'restoreDrawnClip') {
                throw new Error('Expected restoreDrawnClip redo entry');
            }
            const drawnClipId = drawEntry.redoAction.payload.clipId;
            expect(drawEntry.redoAction.payload.ripplePlan?.shiftedClips).toHaveLength(1);
            await undo();

            for (const diverge of [
                () => patchClip('track-audio', 'clip-neighbor', { startBeat: 10, endBeat: 14 }),
                () => patchClip('track-audio', 'clip-neighbor', { startBeat: 8, endBeat: 12, locked: true }),
                () => patchTrack('track-audio', (track) => ({ ...track, frozen: true })),
                () =>
                    patchTrack('track-audio', (track) => ({
                        ...track,
                        frozen: false,
                        clips: [
                            ...track.clips,
                            ClipDummy.create({ id: drawnClipId, trackId: 'track-audio', startBeat: 20, endBeat: 24 }),
                        ],
                    })),
                () => mutateTracks((tracks) => tracks.filter((track) => track.id !== 'track-audio')),
            ]) {
                diverge();
                const before = snapshotAll();
                await redo();
                expectSnapshotUnchanged(before);
            }
        });
    });

    describe('duplicateClip family redo refusal and discardDuplicatedClip undo refusal', () => {
        it.each([
            ['duplicateClip', { type: 'duplicateClip' as const, payload: { clipId: 'clip-audio' } }],
            [
                'duplicateClipAt',
                {
                    type: 'duplicateClipAt' as const,
                    payload: { clipId: 'clip-audio', destinationTrackId: 'track-dest', startBeat: 8 },
                },
            ],
            ['duplicateClipToNextBar', { type: 'duplicateClipToNextBar' as const, payload: { clipId: 'clip-audio' } }],
        ])('%s refuses redo when source deleted, destination frozen, or targetClipId exists', async (_name, action) => {
            for (const diverge of ['delete-source', 'freeze-all', 'collide-target'] as const) {
                seedBaseProject();
                clearUndoHistory();
                await executeAppAction(action);
                const createdClipId = trackStore
                    .value!.tracks.flatMap((track) => track.clips)
                    .find((clip) => !BASE_CLIP_IDS.includes(clip.id as (typeof BASE_CLIP_IDS)[number]))!.id;
                await undo();
                if (diverge === 'delete-source') {
                    removeClipFromTrack('track-audio', 'clip-audio');
                } else if (diverge === 'freeze-all') {
                    mutateTracks((tracks) => tracks.map((track) => ({ ...track, frozen: true })));
                } else {
                    patchTrack('track-dest', (track) => ({
                        ...track,
                        clips: [
                            ...track.clips,
                            ClipDummy.create({ id: createdClipId, trackId: 'track-dest', startBeat: 20, endBeat: 24 }),
                        ],
                    }));
                }
                const before = snapshotAll();
                await redo();
                expectSnapshotUnchanged(before);
                expect(notifications.some((n) => n.level === 'warning')).toBe(true);
            }
        });

        it('discardDuplicatedClip refuses undo on frozen track while allowing undo of a duplicated locked clip', async () => {
            await executeAppAction({ type: 'duplicateClip', payload: { clipId: 'clip-locked' } });
            const copy = trackStore.value!.tracks[0]!.clips.find(
                (clip) => !BASE_CLIP_IDS.includes(clip.id as (typeof BASE_CLIP_IDS)[number])
            )!;
            expect(copy.locked).toBe(true);

            patchTrack('track-audio', (track) => ({ ...track, frozen: true }));
            const beforeFrozen = snapshotAll();
            await undo();
            expectSnapshotUnchanged(beforeFrozen);

            patchTrack('track-audio', (track) => ({ ...track, frozen: false }));
            await undo();
            expect(trackStore.value!.tracks[0]!.clips.some((clip) => clip.id === copy.id)).toBe(false);
        });
    });

    describe('undo and redo step-over (#2881 / #2878)', () => {
        it('steps over conflicted top entries onto guarded clip lifecycle inverses and redos', async () => {
            await executeAppAction({
                type: 'addClip',
                payload: { trackId: 'track-dest', name: 'Step Add', startBeat: 0, endBeat: 4, type: 'audio' },
            });
            await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-audio', ripple: false } });
            await executeAppAction({ type: 'duplicateClip', payload: { clipId: 'clip-neighbor' } });
            pushConflictedTopEntry('past');

            await undo();
            expect(trackStore.value!.tracks[0]!.clips.some((clip) => clip.id === 'clip-audio')).toBe(false);
            expect(trackStore.value!.tracks[1]!.clips).toHaveLength(1);
            await undo();
            expect(trackStore.value!.tracks[0]!.clips.some((clip) => clip.id === 'clip-audio')).toBe(true);
            await undo();
            expect(trackStore.value!.tracks[1]!.clips).toHaveLength(0);

            pushConflictedTopEntry('future');
            await redo();
            expect(trackStore.value!.tracks[1]!.clips).toHaveLength(1);
        });

        it('steps over conflicted top entries for cutClip restoreTrackClipStates and refuses on divergence', async () => {
            clipSelectionStore.set({
                ...defaultClipSelectionState,
                selectedClipId: 'clip-audio',
                selectedClipIds: ['clip-audio'],
            });
            await executeAppAction({ type: 'cutClip' });
            expect(trackStore.value!.tracks[0]!.clips.some((clip) => clip.id === 'clip-audio')).toBe(false);
            pushConflictedTopEntry('past');
            await undo();
            expect(trackStore.value!.tracks[0]!.clips.some((clip) => clip.id === 'clip-audio')).toBe(true);
            pushConflictedTopEntry('future');
            await redo();
            expect(trackStore.value!.tracks[0]!.clips.some((clip) => clip.id === 'clip-audio')).toBe(false);

            patchClip('track-audio', 'clip-neighbor', { name: 'Peer edit' });
            const beforeUndo = snapshotAll();
            await undo();
            expectSnapshotUnchanged(beforeUndo);
        });
    });

    describe('atomic batch requireCompensation safety', () => {
        it.each([
            [
                'addClip',
                {
                    type: 'addClip' as const,
                    payload: { trackId: 'track-dest', name: 'Batch', startBeat: 0, endBeat: 4, type: 'audio' as const },
                },
            ],
            ['removeClip', { type: 'removeClip' as const, payload: { clipId: 'clip-audio', ripple: false } }],
            ['duplicateClip', { type: 'duplicateClip' as const, payload: { clipId: 'clip-audio' } }],
            [
                'duplicateClipAt',
                {
                    type: 'duplicateClipAt' as const,
                    payload: { clipId: 'clip-audio', destinationTrackId: 'track-dest', startBeat: 8 },
                },
            ],
            ['duplicateClipToNextBar', { type: 'duplicateClipToNextBar' as const, payload: { clipId: 'clip-audio' } }],
            [
                'setClipLoopLength',
                { type: 'setClipLoopLength' as const, payload: { clipId: 'clip-audio', loopLength: 4 } },
            ],
            [
                'moveClip',
                { type: 'moveClip' as const, payload: { clipId: 'clip-audio', trackId: 'track-dest', startBeat: 2 } },
            ],
            ['insertTime', { type: 'insertTime' as const, payload: { atBeat: 0, durationBeats: 4 } }],
            ['deleteTime', { type: 'deleteTime' as const, payload: { startBeat: 0, endBeat: 4 } }],
            ['duplicateTimeRange', { type: 'duplicateTimeRange' as const, payload: { startBeat: 0, endBeat: 4 } }],
        ])('commits and undoes %s in requireCompensation atomic batch', async (name, action) => {
            const isGlobalTimeOp = name === 'insertTime' || name === 'deleteTime' || name === 'duplicateTimeRange';
            if (isGlobalTimeOp) {
                removeClipFromTrack('track-audio', 'clip-locked');
            }
            const result = await executeAppActionBatch([action], { source: 'prompt', requireCompensation: true });
            expect(result).toMatchObject({ status: 'committed' });
            await undo();
            expect(trackStore.value!.tracks[0]!.clips.map((clip) => clip.id)).toEqual(
                isGlobalTimeOp ? ['clip-audio', 'clip-neighbor'] : [...BASE_CLIP_IDS]
            );
        });

        it('refuses locked or frozen targets with conflicted status instead of missing-guard error', async () => {
            const lockedResult = await executeAppActionBatch(
                [{ type: 'setClipLoopLength', payload: { clipId: 'clip-locked', loopLength: 4 } }],
                { source: 'prompt', requireCompensation: true }
            );
            expect(lockedResult).toMatchObject({ status: 'conflicted' });

            patchTrack('track-dest', (track) => ({ ...track, frozen: true }));
            const frozenResult = await executeAppActionBatch(
                [
                    {
                        type: 'addClip',
                        payload: { trackId: 'track-dest', name: 'Blocked', startBeat: 0, endBeat: 4, type: 'audio' },
                    },
                ],
                { source: 'prompt', requireCompensation: true }
            );
            expect(frozenResult).toMatchObject({ status: 'conflicted' });
        });
    });

    it('keeps the 11 intentionally unflagged handlers unflagged', () => {
        const handlers = getHandlerMap();
        for (const actionType of [
            'moveClip',
            'setClipLoop',
            'cutClip',
            'pasteClip',
            'insertTime',
            'deleteTime',
            'duplicateTimeRange',
            'bounceSelection',
            'consolidateSelection',
            'copyClip',
            'exportMidi',
        ] as const) {
            expect(handlers[actionType]?.canReportConflict).not.toBe(true);
        }
    });
});
