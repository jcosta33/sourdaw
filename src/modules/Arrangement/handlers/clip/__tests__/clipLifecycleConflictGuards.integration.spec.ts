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

type NotificationEvents = { 'ui.notify': NotifyPayload; 'ui.confirm': ConfirmPayload; 'ui.prompt': PromptPayload };
const NO_METADATA_PORT = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};
const BASE_CLIP_IDS = ['clip-audio', 'clip-neighbor', 'clip-locked'] as const;

let notifications: NotifyPayload[] = [];
let unsubscribe: () => void = () => undefined;

function commit(write: () => void): void {
    const tx = runWithAutomergeStorageTransaction(undefined, write);
    if (tx.status !== 'returned') {
        throw tx.error;
    }
    tx.commit();
    flushAutomergeStorageWrites();
}

function writeTracks(tracks: Track[]): void {
    commit(() => trackStore.set({ tracks, selectedTrackId: tracks[0]?.id ?? null, ghostClips: [] }));
}

function mutateTracks(fn: (tracks: Track[]) => Track[]): void {
    writeTracks(fn(structuredClone(trackStore.value?.tracks ?? [])));
}

function patchTrack(id: string, fn: (track: Track) => Track): void {
    mutateTracks((tracks) => tracks.map((t) => (t.id === id ? fn(t) : t)));
}

function patchClip(trackId: string, clipId: string, patch: Partial<Track['clips'][number]>): void {
    patchTrack(trackId, (t) => ({ ...t, clips: t.clips.map((c) => (c.id === clipId ? { ...c, ...patch } : c)) }));
}

function dropClip(trackId: string, clipId: string): void {
    patchTrack(trackId, (t) => ({ ...t, clips: t.clips.filter((c) => c.id !== clipId) }));
}

function rawProject(): { tracks?: unknown; midi?: unknown } {
    const doc = getCrdtDoc<{ tracks?: unknown; midi?: unknown }>('root');
    if (!doc) {
        throw new Error('Expected root CRDT document');
    }
    return structuredClone({ tracks: doc.tracks, midi: doc.midi });
}

function snap() {
    return {
        raw: rawProject(),
        tracks: structuredClone(trackStore.value),
        history: structuredClone(undoHistoryStore.value),
    };
}

function expectUnchanged(before: ReturnType<typeof snap>): void {
    expect(rawProject()).toEqual(before.raw);
    expect(trackStore.value).toEqual(before.tracks);
    expect(undoHistoryStore.value).toEqual(before.history);
}

function expectRefused(before: ReturnType<typeof snap>): void {
    expectUnchanged(before);
    expect(notifications.some((n) => n.level === 'warning')).toBe(true);
}

function addClipTo(trackId: string, id: string, startBeat: number): void {
    patchTrack(trackId, (t) => ({
        ...t,
        clips: [...t.clips, ClipDummy.create({ id, trackId, startBeat, endBeat: startBeat + 4 })],
    }));
}

function freezeTrack(trackId: string, frozen = true): void {
    patchTrack(trackId, (t) => ({ ...t, frozen }));
}

function dropTrack(trackId: string): void {
    mutateTracks((tracks) => tracks.filter((t) => t.id !== trackId));
}

function seedBase(): void {
    const clips = [
        ClipDummy.create({ id: 'clip-audio', trackId: 'track-audio', name: 'Audio Base', startBeat: 0, endBeat: 4 }),
        ClipDummy.create({ id: 'clip-neighbor', trackId: 'track-audio', name: 'Neighbor', startBeat: 8, endBeat: 12 }),
        ClipDummy.create({
            id: 'clip-locked',
            trackId: 'track-audio',
            name: 'Locked',
            startBeat: 16,
            endBeat: 20,
            locked: true,
        }),
    ];
    writeTracks([
        TrackDummy.create({ id: 'track-audio', name: 'Audio', kind: 'audio', clips }),
        TrackDummy.create({ id: 'track-dest', name: 'Destination', kind: 'audio', clips: [] }),
    ]);
    commit(() => {
        takeLaneStore.set({ lanes: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        transportStore.set({ ...defaultTransportState, isPlaying: false, isRecording: false, tempo: 120 });
        tempoMapStore.set({ changes: [] });
    });
    timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
    clipSelectionStore.set(defaultClipSelectionState);
    notifications = [];
}

function pushConflictedTopEntry(side: 'past' | 'future'): void {
    const current = undoHistoryStore.value ?? { past: [], future: [] };
    const payload = { clipId: 'clip-audio', name: 'New', expectedName: 'Never Matches' };
    const entry = {
        kind: 'action' as const,
        id: `${side}-conflicted-top`,
        label: `Stale top ${side}`,
        timestamp: 999,
        source: 'manual' as const,
        action: { type: 'renameClip' as const, payload },
        inverseAction: { type: 'renameClip' as const, payload: { ...payload, name: 'Old' } },
    };
    undoHistoryStore.set({
        past: side === 'past' ? [...current.past, entry] : current.past,
        future: side === 'future' ? [entry, ...current.future] : current.future,
    });
}

function nonBaseClipId(): string {
    return trackStore
        .value!.tracks.flatMap((t) => t.clips)
        .find((c) => !BASE_CLIP_IDS.includes(c.id as (typeof BASE_CLIP_IDS)[number]))!.id;
}

describe('clip lifecycle conflict guards integration (#8414 slice 4g)', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        Container.clear();
        const bus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribe = bus.on('ui.notify', (payload) => {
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
        seedBase();
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        unsubscribe();
        unsubscribe = () => undefined;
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
                    addClipTo('track-audio', createdId, 24);
                } else if (label === 'missing track') {
                    dropTrack('track-dest');
                } else if (label === 'frozen track') {
                    freezeTrack('track-dest');
                } else {
                    mutateCrdtDoc<{ tracks: { tracks: Array<{ id: string; kind: string }> } }>({
                        id: 'root',
                        changeFn: (doc) => {
                            const target = doc.tracks.tracks.find((t) => t.id === 'track-dest');
                            if (target) {
                                target.kind = 'vca';
                            }
                        },
                    });
                    trackStore.hydrate();
                }
                const before = snap();
                notifications = [];
                await redo();
                expectRefused(before);
                expect(notifications.some((n) => n.level === 'warning')).toBe(true);
            }
        );
    });

    describe('removeClip and restoreClip refusal', () => {
        it('refuses undo on recreated clip, missing track, or frozen track', async () => {
            for (const diverge of ['recreate', 'delete-track', 'freeze'] as const) {
                seedBase();
                clearUndoHistory();
                await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-audio', ripple: false } });
                if (diverge === 'recreate') {
                    addClipTo('track-audio', 'clip-audio', 0);
                } else if (diverge === 'delete-track') {
                    dropTrack('track-audio');
                } else {
                    freezeTrack('track-audio');
                }
                const before = snap();
                notifications = [];
                await undo();
                expectRefused(before);
                expect(notifications.some((n) => n.level === 'warning')).toBe(true);
            }
        });

        it('refuses redo when clip was edited, track frozen, or clip deleted', async () => {
            for (const diverge of ['edit', 'freeze', 'delete'] as const) {
                seedBase();
                clearUndoHistory();
                await executeAppAction({ type: 'removeClip', payload: { clipId: 'clip-audio', ripple: false } });
                await undo();
                if (diverge === 'edit') {
                    patchClip('track-audio', 'clip-audio', { name: 'Peer edit' });
                } else if (diverge === 'freeze') {
                    freezeTrack('track-audio');
                } else {
                    dropClip('track-audio', 'clip-audio');
                }
                const before = snap();
                notifications = [];
                await redo();
                expectRefused(before);
                expect(notifications.some((n) => n.level === 'warning')).toBe(true);
            }
        });
    });

    describe('restoreDrawnClip redo refusal', () => {
        it('refuses redo without partial writes on each isolated divergence case', async () => {
            for (const diverge of ['moved', 'locked', 'frozen', 'exists', 'missing-track'] as const) {
                seedBase();
                clearUndoHistory();
                dropClip('track-audio', 'clip-locked');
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
                const entry = undoHistoryStore.value?.past.at(-1);
                if (entry?.kind !== 'action' || entry.redoAction?.type !== 'restoreDrawnClip') {
                    throw new Error('Expected restoreDrawnClip redo entry');
                }
                const drawnClipId = entry.redoAction.payload.clipId;
                expect(entry.redoAction.payload.ripplePlan?.shiftedClips).toHaveLength(1);
                await undo();

                if (diverge === 'moved') {
                    patchClip('track-audio', 'clip-neighbor', { startBeat: 10, endBeat: 14 });
                } else if (diverge === 'locked') {
                    patchClip('track-audio', 'clip-neighbor', { locked: true });
                } else if (diverge === 'frozen') {
                    freezeTrack('track-audio');
                } else if (diverge === 'exists') {
                    addClipTo('track-audio', drawnClipId, 20);
                } else {
                    dropTrack('track-audio');
                }
                const before = snap();
                notifications = [];
                await redo();
                expectRefused(before);
            }
        });
    });

    describe('duplicateClip family and discardDuplicatedClip', () => {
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
        ])('%s refuses redo on deleted source, frozen track, or colliding targetClipId', async (_name, action) => {
            for (const diverge of ['delete-source', 'freeze-all', 'collide-target'] as const) {
                seedBase();
                clearUndoHistory();
                await executeAppAction(action);
                const createdClipId = nonBaseClipId();
                await undo();
                if (diverge === 'delete-source') {
                    dropClip('track-audio', 'clip-audio');
                } else if (diverge === 'freeze-all') {
                    mutateTracks((tracks) => tracks.map((t) => ({ ...t, frozen: true })));
                } else {
                    addClipTo('track-dest', createdClipId, 20);
                }
                const before = snap();
                notifications = [];
                await redo();
                expectRefused(before);
                expect(notifications.some((n) => n.level === 'warning')).toBe(true);
            }
        });

        it('keeps fresh missing-source duplicateClipAt as silent no-op while replay redo refuses', async () => {
            const before = snap();
            await expect(
                executeAppAction({
                    type: 'duplicateClipAt',
                    payload: { clipId: 'clip-missing', destinationTrackId: 'track-dest', startBeat: 8 },
                })
            ).resolves.toBeUndefined();
            expectUnchanged(before);
            expect(notifications).toEqual([]);

            await executeAppAction({
                type: 'duplicateClipAt',
                payload: { clipId: 'clip-audio', destinationTrackId: 'track-dest', startBeat: 8 },
            });
            await undo();
            dropClip('track-audio', 'clip-audio');
            const beforeRedo = snap();
            notifications = [];
            await redo();
            expectRefused(beforeRedo);
        });

        it('discardDuplicatedClip refuses undo on frozen track while allowing undo of a duplicated locked clip', async () => {
            await executeAppAction({ type: 'duplicateClip', payload: { clipId: 'clip-locked' } });
            const copy = trackStore.value!.tracks[0]!.clips.find((c) => c.id === nonBaseClipId())!;
            expect(copy.locked).toBe(true);

            freezeTrack('track-audio');
            const beforeFrozen = snap();
            notifications = [];
            await undo();
            expectRefused(beforeFrozen);

            freezeTrack('track-audio', false);
            await undo();
            expect(trackStore.value!.tracks[0]!.clips.some((c) => c.id === copy.id)).toBe(false);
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

            notifications = [];
            await undo();
            expect(undoHistoryStore.value?.past.some((e) => e.id === 'past-conflicted-top')).toBe(true);
            expect(notifications.some((n) => n.level === 'warning')).toBe(true);
            expect(trackStore.value!.tracks[0]!.clips.some((c) => c.id === 'clip-audio')).toBe(false);
            expect(trackStore.value!.tracks[1]!.clips).toHaveLength(1);
            await undo();
            expect(trackStore.value!.tracks[0]!.clips.some((c) => c.id === 'clip-audio')).toBe(true);
            await undo();
            expect(trackStore.value!.tracks[1]!.clips).toHaveLength(0);

            pushConflictedTopEntry('future');
            notifications = [];
            await redo();
            expect(undoHistoryStore.value?.future.some((e) => e.id === 'future-conflicted-top')).toBe(true);
            expect(notifications.some((n) => n.level === 'warning')).toBe(true);
            expect(trackStore.value!.tracks[1]!.clips).toHaveLength(1);
        });

        it('steps over conflicted top entries for cutClip and refuses diverged undo and redo', async () => {
            clipSelectionStore.set({
                ...defaultClipSelectionState,
                selectedClipId: 'clip-audio',
                selectedClipIds: ['clip-audio'],
            });
            await executeAppAction({ type: 'cutClip' });
            pushConflictedTopEntry('past');
            notifications = [];
            await undo();
            expect(undoHistoryStore.value?.past.some((e) => e.id === 'past-conflicted-top')).toBe(true);
            expect(notifications.some((n) => n.level === 'warning')).toBe(true);
            expect(trackStore.value!.tracks[0]!.clips.some((c) => c.id === 'clip-audio')).toBe(true);

            pushConflictedTopEntry('future');
            notifications = [];
            await redo();
            expect(undoHistoryStore.value?.future.some((e) => e.id === 'future-conflicted-top')).toBe(true);
            expect(notifications.some((n) => n.level === 'warning')).toBe(true);
            expect(trackStore.value!.tracks[0]!.clips.some((c) => c.id === 'clip-audio')).toBe(false);

            patchClip('track-audio', 'clip-neighbor', { name: 'Peer edit undo' });
            const beforeUndo = snap();
            notifications = [];
            await undo();
            expectRefused(beforeUndo);

            patchClip('track-audio', 'clip-neighbor', { name: 'Neighbor' });
            await undo();
            patchClip('track-audio', 'clip-neighbor', { name: 'Peer edit redo' });
            const beforeRedo = snap();
            notifications = [];
            await redo();
            expectRefused(beforeRedo);
        });
    });

    describe('atomic batch requireCompensation safety', () => {
        const opts = { source: 'prompt' as const, requireCompensation: true };
        const addA = {
            type: 'addClip' as const,
            payload: { trackId: 'track-dest', name: 'Batch', startBeat: 0, endBeat: 4, type: 'audio' as const },
        };
        const rmA = { type: 'removeClip' as const, payload: { clipId: 'clip-audio', ripple: false } };
        const cases = [
            addA,
            rmA,
            { type: 'duplicateClip' as const, payload: { clipId: 'clip-audio' } },
            {
                type: 'duplicateClipAt' as const,
                payload: { clipId: 'clip-audio', destinationTrackId: 'track-dest', startBeat: 8 },
            },
            { type: 'duplicateClipToNextBar' as const, payload: { clipId: 'clip-audio' } },
            { type: 'setClipLoopLength' as const, payload: { clipId: 'clip-audio', loopLength: 4 } },
            { type: 'moveClip' as const, payload: { clipId: 'clip-audio', trackId: 'track-dest', startBeat: 2 } },
            { type: 'insertTime' as const, payload: { atBeat: 0, durationBeats: 4 } },
            { type: 'deleteTime' as const, payload: { startBeat: 0, endBeat: 4 } },
            { type: 'duplicateTimeRange' as const, payload: { startBeat: 0, endBeat: 4 } },
        ];
        it.each(cases)('commits and undoes $type in requireCompensation atomic batch', async (action) => {
            const isGlobal =
                action.type === 'insertTime' || action.type === 'deleteTime' || action.type === 'duplicateTimeRange';
            if (isGlobal) {
                dropClip('track-audio', 'clip-locked');
            }
            expect(await executeAppActionBatch([action], opts)).toMatchObject({ status: 'committed' });
            await undo();
            expect(trackStore.value!.tracks[0]!.clips.map((c) => c.id)).toEqual(
                isGlobal ? ['clip-audio', 'clip-neighbor'] : [...BASE_CLIP_IDS]
            );
        });

        it('refuses locked, frozen, and mid-batch colliding atomic batches without partial writes', async () => {
            const lockedAction = {
                type: 'setClipLoopLength' as const,
                payload: { clipId: 'clip-locked', loopLength: 4 },
            };
            expect(await executeAppActionBatch([lockedAction], opts)).toMatchObject({ status: 'conflicted' });
            const dupPair = (id: string) =>
                ['A', 'B'].map((name, index) => ({
                    type: 'addClip' as const,
                    payload: { ...addA.payload, id, name, startBeat: index * 4, endBeat: index * 4 + 4 },
                }));
            for (const batch of [dupPair('batch-dup-id'), [rmA, ...dupPair('batch-dup-id-2')]]) {
                const before = snap();
                expect(await executeAppActionBatch(batch, opts)).toMatchObject({ status: 'conflicted' });
                expectUnchanged(before);
            }
            freezeTrack('track-dest');
            expect(await executeAppActionBatch([addA], opts)).toMatchObject({ status: 'conflicted' });
        });
    });

    it('keeps the 11 intentionally unflagged handlers unflagged', () => {
        const handlers = getHandlerMap();
        const unflagged = [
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
        ] as const;
        for (const actionType of unflagged) {
            expect(handlers[actionType]?.canReportConflict).not.toBe(true);
        }
    });
});
