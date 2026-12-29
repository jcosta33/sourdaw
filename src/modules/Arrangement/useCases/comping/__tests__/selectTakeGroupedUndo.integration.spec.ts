import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { initInputMonitoringProjectAccess } from '#/app/initInputMonitoringProjectAccess';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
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
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type TrackRemovedPayload } from '../../../events/TrackRemovedEvent';
import { type TrackSelectionChangedPayload } from '../../../events/TrackSelectionChangedEvent';
import { type TakeLane } from '../../../models/TakeLane';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { type Track, trackStore } from '../../../stores/trackStore';
import { setArrangementEventBus } from '../../arrangementEventBus';
import { getArrangementHandlers } from '../../getArrangementHandlers';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

type RawRootDoc = {
    tracks?: { tracks: Track[] };
    takeLanes?: { lanes: TakeLane[] };
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

let notifications: NotifyPayload[] = [];
let unsubscribeFromNotifications: () => void = () => undefined;

function rawTracks(): Track[] {
    const value = getCrdtDoc<RawRootDoc>('root')?.tracks?.tracks;
    if (!value) {
        throw new Error('Expected raw track authority');
    }
    return value;
}

function rawTakeLanes(): TakeLane[] {
    const value = getCrdtDoc<RawRootDoc>('root')?.takeLanes?.lanes;
    if (!value) {
        throw new Error('Expected raw take-lane authority');
    }
    return value;
}

function snapshotStoreAndRaw() {
    flushAutomergeStorageWrites();
    return {
        tracks: structuredClone(trackStore.value?.tracks ?? []),
        lanes: structuredClone(takeLaneStore.value?.lanes ?? []),
        rawTracks: structuredClone(rawTracks()),
        rawLanes: structuredClone(rawTakeLanes()),
    };
}

function selectedTakeIdsInFirstLane(lanes: TakeLane[]): string[] {
    const lane = lanes[0];
    if (!lane) {
        return [];
    }
    const selected = lane.takes.filter((take) => take.selected);
    return selected.map((take) => take.id).sort();
}

function expectStoreAndRawEqual(expected: { tracks: Track[]; lanes: TakeLane[] }): void {
    flushAutomergeStorageWrites();
    expect(trackStore.value?.tracks).toEqual(expected.tracks);
    expect(takeLaneStore.value?.lanes).toEqual(expected.lanes);
    expect(rawTracks()).toEqual(expected.tracks);
    expect(rawTakeLanes()).toEqual(expected.lanes);
}

describe('grouped take-selection and clipless-take restore undo (#7733)', () => {
    beforeEach(() => {
        Container.clear();
        fillCommandRegisteredPorts();
        fillAudioEngineToken();
        initInputMonitoringProjectAccess();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('selectTake grouped undo #7733');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        setArrangementEventBus(
            createEventBus<{
                'track.removed': TrackRemovedPayload;
                'track.selectionChanged': TrackSelectionChangedPayload;
            }>()
        );
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        transportStore.set({ ...defaultTransportState, tempo: 120 });
        tempoMapStore.set({ changes: [] });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        unsubscribeFromNotifications();
        takeLaneStore.set({ lanes: [] });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        tempoMapStore.set({ changes: [] });
        transportStore.set(structuredClone(defaultTransportState));
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        Container.clear();
    });

    it('Defect 1a: undoes and redoes same-track audio splitClip + selectTake in a plain batch', async () => {
        const clipA = ClipDummy.create({ id: 'clip-a', trackId: 'track-1', type: 'audio', startBeat: 0, endBeat: 8 });
        const track1 = TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [clipA] });
        const lane: TakeLane = {
            id: 'lane-1',
            trackId: 'track-1',
            takes: [
                { id: 'take-a', clipId: 'clip-other-a', name: 'A', startBeat: 0, endBeat: 8, selected: true },
                { id: 'take-b', clipId: 'clip-other-b', name: 'B', startBeat: 0, endBeat: 8, selected: false },
            ],
            activeCompRegions: [],
        };
        trackStore.set({ tracks: [track1], selectedTrackId: 'track-1', ghostClips: [] });
        takeLaneStore.set({ lanes: [lane] });
        const before = snapshotStoreAndRaw();

        await expect(
            executeAppActionBatch(
                [
                    { type: 'splitClip', payload: { clipId: 'clip-a', beat: 4 } },
                    { type: 'selectTake', payload: { trackId: 'track-1', takeId: 'take-b' } },
                ],
                { groupId: 'defect-1a-same-track-split-select-take' }
            )
        ).resolves.toMatchObject({ status: 'committed' });

        const afterForward = snapshotStoreAndRaw();
        expect(afterForward.tracks[0]?.clips).toHaveLength(2);
        expect(afterForward.lanes[0]?.takes.find((take) => take.id === 'take-b')?.selected).toBe(true);
        expect(afterForward.rawLanes).toEqual(afterForward.lanes);

        await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
        expect(notifications.filter((entry) => entry.level === 'warning')).toEqual([]);
        expectStoreAndRawEqual({ tracks: before.tracks, lanes: before.lanes });

        await redo();
        expect(notifications.filter((entry) => entry.level === 'warning')).toEqual([]);
        expectStoreAndRawEqual({ tracks: afterForward.tracks, lanes: afterForward.lanes });
    });

    it('Defect 1b: undoes and redoes cross-track audio splitClip + selectTake in a plain batch', async () => {
        const clip1 = ClipDummy.create({ id: 'clip-1', trackId: 'track-1', type: 'audio', startBeat: 0, endBeat: 8 });
        const clip2 = ClipDummy.create({ id: 'clip-2', trackId: 'track-2', type: 'audio', startBeat: 0, endBeat: 8 });
        const track1 = TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [clip1] });
        const track2 = TrackDummy.create({ id: 'track-2', kind: 'audio', clips: [clip2] });
        const lane2: TakeLane = {
            id: 'lane-2',
            trackId: 'track-2',
            takes: [
                { id: 'take-a', clipId: 'clip-2', name: 'A', startBeat: 0, endBeat: 8, selected: true },
                { id: 'take-b', clipId: 'clip-2-b', name: 'B', startBeat: 0, endBeat: 8, selected: false },
            ],
            activeCompRegions: [],
        };
        trackStore.set({ tracks: [track1, track2], selectedTrackId: 'track-1', ghostClips: [] });
        takeLaneStore.set({ lanes: [lane2] });
        const before = snapshotStoreAndRaw();

        await expect(
            executeAppActionBatch(
                [
                    { type: 'splitClip', payload: { clipId: 'clip-1', beat: 2 } },
                    { type: 'selectTake', payload: { trackId: 'track-2', takeId: 'take-b' } },
                ],
                { groupId: 'defect-1b-cross-track-split-select-take' }
            )
        ).resolves.toMatchObject({ status: 'committed' });

        const afterForward = snapshotStoreAndRaw();
        expect(afterForward.tracks[0]?.clips).toHaveLength(2);
        expect(afterForward.lanes[0]?.takes.find((take) => take.id === 'take-b')?.selected).toBe(true);
        expect(afterForward.rawLanes).toEqual(afterForward.lanes);

        await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
        expect(notifications.filter((entry) => entry.level === 'warning')).toEqual([]);
        expectStoreAndRawEqual({ tracks: before.tracks, lanes: before.lanes });

        await redo();
        expect(notifications.filter((entry) => entry.level === 'warning')).toEqual([]);
        expectStoreAndRawEqual({ tracks: afterForward.tracks, lanes: afterForward.lanes });
    });

    it('Defect 1c: undoes and redoes splitClip that re-keys a take paired with selectTake in both orders', async () => {
        for (const order of ['split-first', 'select-first'] as const) {
            const clipA = ClipDummy.create({
                id: 'clip-a',
                trackId: 'track-1',
                type: 'audio',
                startBeat: 0,
                endBeat: 8,
            });
            const track1 = TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [clipA] });
            const lane: TakeLane = {
                id: 'lane-1',
                trackId: 'track-1',
                takes: [
                    { id: 'take-a', clipId: 'clip-a', name: 'A', startBeat: 0, endBeat: 8, selected: true },
                    { id: 'take-b', clipId: 'clip-b', name: 'B', startBeat: 0, endBeat: 8, selected: false },
                ],
                activeCompRegions: [],
            };
            clearUndoHistory();
            resetActionReplayAuthority();
            notifications = [];
            trackStore.set({ tracks: [track1], selectedTrackId: 'track-1', ghostClips: [] });
            takeLaneStore.set({ lanes: [lane] });
            const before = snapshotStoreAndRaw();

            const splitAction = { type: 'splitClip' as const, payload: { clipId: 'clip-a', beat: 4 } };
            const selectAction = { type: 'selectTake' as const, payload: { trackId: 'track-1', takeId: 'take-b' } };
            const actions = order === 'split-first' ? [splitAction, selectAction] : [selectAction, splitAction];

            await expect(executeAppActionBatch(actions, { groupId: `defect-1c-${order}` })).resolves.toMatchObject({
                status: 'committed',
            });

            const afterForward = snapshotStoreAndRaw();
            expect(afterForward.tracks[0]?.clips).toHaveLength(2);
            expect(afterForward.lanes[0]?.takes).toHaveLength(3);
            expect(afterForward.lanes[0]?.takes.find((take) => take.id === 'take-a')).toMatchObject({
                startBeat: 0,
                endBeat: 4,
                selected: false,
            });
            expect(
                afterForward.lanes[0]?.takes.find((take) => take.id === 'take-a:time-delete-right:4:4')
            ).toMatchObject({
                startBeat: 4,
                endBeat: 8,
                selected: false,
            });
            expect(afterForward.lanes[0]?.takes.find((take) => take.id === 'take-b')?.selected).toBe(true);
            expect(afterForward.rawLanes).toEqual(afterForward.lanes);

            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
            expect(notifications.filter((entry) => entry.level === 'warning')).toEqual([]);
            expectStoreAndRawEqual({ tracks: before.tracks, lanes: before.lanes });

            await redo();
            expect(notifications.filter((entry) => entry.level === 'warning')).toEqual([]);
            expectStoreAndRawEqual({ tracks: afterForward.tracks, lanes: afterForward.lanes });
        }
    });

    it('preserves a single selected take across [selectTake(b), splitClip(a), selectTake(a)]', async () => {
        const clipA = ClipDummy.create({ id: 'clip-a', trackId: 'track-1', type: 'audio', startBeat: 0, endBeat: 8 });
        const track1 = TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [clipA] });
        const lane: TakeLane = {
            id: 'lane-1',
            trackId: 'track-1',
            takes: [
                { id: 'take-a', clipId: 'clip-a', name: 'A', startBeat: 0, endBeat: 8, selected: true },
                { id: 'take-b', clipId: 'clip-b', name: 'B', startBeat: 0, endBeat: 8, selected: false },
            ],
            activeCompRegions: [],
        };
        trackStore.set({ tracks: [track1], selectedTrackId: 'track-1', ghostClips: [] });
        takeLaneStore.set({ lanes: [lane] });
        const before = snapshotStoreAndRaw();

        await expect(
            executeAppActionBatch(
                [
                    { type: 'selectTake', payload: { trackId: 'track-1', takeId: 'take-b' } },
                    { type: 'splitClip', payload: { clipId: 'clip-a', beat: 4 } },
                    { type: 'selectTake', payload: { trackId: 'track-1', takeId: 'take-a' } },
                ],
                { groupId: 'three-step-select-split-select' }
            )
        ).resolves.toMatchObject({ status: 'committed' });

        const afterForward = snapshotStoreAndRaw();
        expect(afterForward.tracks[0]?.clips).toHaveLength(2);
        expect(afterForward.lanes[0]?.takes).toHaveLength(3);
        expect(afterForward.lanes[0]?.takes.filter((take) => take.selected).map((take) => take.id)).toEqual(['take-a']);
        expect(afterForward.lanes[0]?.takes.find((take) => take.id === 'take-a:time-delete-right:4:4')).toMatchObject({
            startBeat: 4,
            endBeat: 8,
            selected: false,
        });
        expect(afterForward.rawLanes).toEqual(afterForward.lanes);

        await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
        expect(notifications.filter((entry) => entry.level === 'warning')).toEqual([]);
        expectStoreAndRawEqual({ tracks: before.tracks, lanes: before.lanes });

        await redo();
        expect(notifications.filter((entry) => entry.level === 'warning')).toEqual([]);
        expectStoreAndRawEqual({ tracks: afterForward.tracks, lanes: afterForward.lanes });
    });

    it('projects MIDI splitClip re-keys when paired with selectTake in a plain batch', async () => {
        const clipM = ClipDummy.create({ id: 'clip-m', trackId: 'track-1', type: 'midi', startBeat: 0, endBeat: 8 });
        const track1 = TrackDummy.create({ id: 'track-1', kind: 'midi', clips: [clipM] });
        const lane: TakeLane = {
            id: 'lane-1',
            trackId: 'track-1',
            takes: [
                { id: 'take-m', clipId: 'clip-m', name: 'M', startBeat: 0, endBeat: 8, selected: true },
                { id: 'take-b', clipId: 'clip-b', name: 'B', startBeat: 0, endBeat: 8, selected: false },
            ],
            activeCompRegions: [],
        };
        trackStore.set({ tracks: [track1], selectedTrackId: 'track-1', ghostClips: [] });
        takeLaneStore.set({ lanes: [lane] });
        const before = snapshotStoreAndRaw();
        const rightTakeId = 'take-m:time-delete-right:4:4';

        await expect(
            executeAppActionBatch(
                [
                    { type: 'splitClip', payload: { clipId: 'clip-m', beat: 4 } },
                    { type: 'selectTake', payload: { trackId: 'track-1', takeId: rightTakeId } },
                ],
                { groupId: 'midi-split-select-right-take' }
            )
        ).resolves.toMatchObject({ status: 'committed' });

        const afterForward = snapshotStoreAndRaw();
        expect(afterForward.tracks[0]?.clips).toHaveLength(2);
        expect(afterForward.lanes[0]?.takes).toHaveLength(3);
        expect(afterForward.lanes[0]?.takes.filter((take) => take.selected).map((take) => take.id)).toEqual([
            rightTakeId,
        ]);
        expect(afterForward.rawLanes).toEqual(afterForward.lanes);

        await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
        expect(notifications.filter((entry) => entry.level === 'warning')).toEqual([]);
        expectStoreAndRawEqual({ tracks: before.tracks, lanes: before.lanes });

        await redo();
        expect(notifications.filter((entry) => entry.level === 'warning')).toEqual([]);
        expectStoreAndRawEqual({ tracks: afterForward.tracks, lanes: afterForward.lanes });
    });

    it('restores both split fragments when an ungrouped batch selection step is undone', async () => {
        const clipA = ClipDummy.create({ id: 'clip-a', trackId: 'track-1', type: 'audio', startBeat: 0, endBeat: 8 });
        const clipB = ClipDummy.create({ id: 'clip-b', trackId: 'track-1', type: 'audio', startBeat: 0, endBeat: 8 });
        const track1 = TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [clipA, clipB] });
        const lane: TakeLane = {
            id: 'lane-1',
            trackId: 'track-1',
            takes: [
                { id: 'take-a', clipId: 'clip-a', name: 'A', startBeat: 0, endBeat: 8, selected: true },
                { id: 'take-b', clipId: 'clip-b', name: 'B', startBeat: 0, endBeat: 8, selected: false },
            ],
            activeCompRegions: [],
        };
        trackStore.set({ tracks: [track1], selectedTrackId: 'track-1', ghostClips: [] });
        takeLaneStore.set({ lanes: [lane] });
        const before = snapshotStoreAndRaw();
        const rightTakeId = 'take-a:time-delete-right:4:4';

        await expect(
            executeAppActionBatch([
                { type: 'splitClip', payload: { clipId: 'clip-a', beat: 4 } },
                { type: 'selectTake', payload: { trackId: 'track-1', takeId: 'take-b' } },
            ])
        ).resolves.toMatchObject({ status: 'committed' });

        const afterForward = snapshotStoreAndRaw();
        expect(afterForward.tracks[0]?.clips).toHaveLength(3);
        expect(selectedTakeIdsInFirstLane(afterForward.lanes)).toEqual(['take-b']);
        expect(undoHistoryStore.value?.past.map((entry) => entry.groupId)).toEqual([undefined, undefined]);

        await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
        const afterSelectionUndo = snapshotStoreAndRaw();
        expect(afterSelectionUndo.tracks[0]?.clips).toHaveLength(3);
        expect(selectedTakeIdsInFirstLane(afterSelectionUndo.lanes)).toEqual(['take-a', rightTakeId].sort());
        expect(afterSelectionUndo.rawLanes).toEqual(afterSelectionUndo.lanes);

        await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
        expectStoreAndRawEqual({ tracks: before.tracks, lanes: before.lanes });

        await redo();
        expect(selectedTakeIdsInFirstLane(snapshotStoreAndRaw().lanes)).toEqual(['take-a', rightTakeId].sort());
        await redo();
        expectStoreAndRawEqual({ tracks: afterForward.tracks, lanes: afterForward.lanes });
    });

    it('Defect 2: undoes and redoes [selectTake(b), removeTrack] when the previously selected take is clipless', async () => {
        const clipB = ClipDummy.create({ id: 'clip-b', trackId: 'track-1', type: 'audio', startBeat: 0, endBeat: 8 });
        const track1 = TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [clipB] });
        const lane: TakeLane = {
            id: 'lane-1',
            trackId: 'track-1',
            takes: [
                { id: 'take-z', clipId: 'clip-gone', name: 'Z', startBeat: 0, endBeat: 8, selected: true },
                { id: 'take-b', clipId: 'clip-b', name: 'B', startBeat: 0, endBeat: 8, selected: false },
            ],
            activeCompRegions: [],
        };
        trackStore.set({ tracks: [track1], selectedTrackId: 'track-1', ghostClips: [] });
        takeLaneStore.set({ lanes: [lane] });
        const before = snapshotStoreAndRaw();

        await expect(
            executeAppActionBatch(
                [
                    { type: 'selectTake', payload: { trackId: 'track-1', takeId: 'take-b' } },
                    { type: 'removeTrack', payload: { trackId: 'track-1' } },
                ],
                { groupId: 'defect-2-select-take-remove-track-clipless' }
            )
        ).resolves.toMatchObject({ status: 'committed' });

        const afterForward = snapshotStoreAndRaw();
        expect(afterForward.tracks).toEqual([]);
        expect(afterForward.lanes).toEqual([]);
        expect(afterForward.rawLanes).toEqual([]);

        await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
        expect(notifications.filter((entry) => entry.level === 'warning')).toEqual([]);
        expectStoreAndRawEqual({ tracks: before.tracks, lanes: before.lanes });

        await redo();
        expect(notifications.filter((entry) => entry.level === 'warning')).toEqual([]);
        expectStoreAndRawEqual({ tracks: [], lanes: [] });
        expect(undoHistoryStore.value?.past).toHaveLength(2);
    });

    it('Defect 3: undoes and redoes single removeTrack preserving a clipless take alongside a live take', async () => {
        const clipA = ClipDummy.create({ id: 'clip-a', trackId: 'track-1', type: 'audio', startBeat: 0, endBeat: 8 });
        const track1 = TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [clipA] });
        const lane: TakeLane = {
            id: 'lane-1',
            trackId: 'track-1',
            takes: [
                { id: 'take-a', clipId: 'clip-a', name: 'A', startBeat: 0, endBeat: 8, selected: true },
                { id: 'take-orphan', clipId: 'clip-gone', name: 'Orphan', startBeat: 0, endBeat: 8, selected: false },
            ],
            activeCompRegions: [],
        };
        trackStore.set({ tracks: [track1], selectedTrackId: 'track-1', ghostClips: [] });
        takeLaneStore.set({ lanes: [lane] });
        const before = snapshotStoreAndRaw();

        await executeAppAction({ type: 'removeTrack', payload: { trackId: 'track-1' } });
        expectStoreAndRawEqual({ tracks: [], lanes: [] });

        await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
        expect(notifications.filter((entry) => entry.level === 'warning')).toEqual([]);
        expectStoreAndRawEqual({ tracks: before.tracks, lanes: before.lanes });

        await redo();
        expect(notifications.filter((entry) => entry.level === 'warning')).toEqual([]);
        expectStoreAndRawEqual({ tracks: [], lanes: [] });
    });
});
