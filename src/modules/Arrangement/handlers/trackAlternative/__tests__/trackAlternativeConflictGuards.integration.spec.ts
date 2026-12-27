import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    redo,
    resetActionReplayAuthority,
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
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { type Track, trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

type RootDocument = { tracks: { tracks: Track[] } };
type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

let notifications: NotifyPayload[] = [];
let unsubscribeNotifications: () => void = () => undefined;

function readRawTrack(trackId = 'track-1'): Track | undefined {
    flushAutomergeStorageWrites();
    return getCrdtDoc<RootDocument>('root')?.tracks.tracks.find((track) => track.id === trackId);
}

describe('trackAlternative conflict guards and batch compensation', () => {
    beforeEach(() => {
        Container.clear();
        fillActionDispatchRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('trackAlternative conflict guards');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        const bus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeNotifications = bus.on('ui.notify', (payload) => {
            notifications.push(payload);
        });
        setNotificationEventBus(bus);
        takeLaneStore.set({ lanes: [] });
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    kind: 'midi',
                    activeAlternativeId: 'alt-1',
                    clips: [],
                    alternatives: [
                        { id: 'alt-1', name: 'Main', clips: [] },
                        { id: 'alt-2', name: 'Alt 2', clips: [] },
                    ],
                }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        unsubscribeNotifications();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        configureAutomergeStoragePort(null);
        Container.clear();
        removeCrdtDoc('root');
    });

    it('conflicts on undo and redo for createTrackAlternative after collaborator divergence', async () => {
        await executeAppAction({
            type: 'createTrackAlternative',
            payload: { trackId: 'track-1', name: 'Alt 3', duplicateActive: false, alternativeId: 'alt-3' },
        });
        expect(readRawTrack()?.activeAlternativeId).toBe('alt-3');

        mutateCrdtDoc<RootDocument>({
            id: 'root',
            changeFn: (doc) => {
                doc.tracks.tracks[0]!.activeAlternativeId = 'alt-2';
            },
        });
        trackStore.hydrate();
        const createUndo = await undo({ stepOverConflicts: false });
        expect(createUndo.headConsumed).toBe(false);
        expect(readRawTrack()?.activeAlternativeId).toBe('alt-2');
        expect(readRawTrack()?.alternatives.map((alt) => alt.id)).toEqual(['alt-1', 'alt-2', 'alt-3']);
        expect(undoStore.value?.past).toHaveLength(1);

        mutateCrdtDoc<RootDocument>({
            id: 'root',
            changeFn: (doc) => {
                doc.tracks.tracks[0]!.activeAlternativeId = 'alt-3';
            },
        });
        trackStore.hydrate();
        expect((await undo()).headConsumed).toBe(true);
        expect(readRawTrack()?.activeAlternativeId).toBe('alt-1');
        expect(readRawTrack()?.alternatives.map((alt) => alt.id)).toEqual(['alt-1', 'alt-2']);

        mutateCrdtDoc<RootDocument>({
            id: 'root',
            changeFn: (doc) => {
                doc.tracks.tracks[0]!.activeAlternativeId = 'alt-2';
            },
        });
        trackStore.hydrate();
        await redo();
        expect(readRawTrack()?.activeAlternativeId).toBe('alt-2');
        expect(readRawTrack()?.alternatives.map((alt) => alt.id)).toEqual(['alt-1', 'alt-2']);
        expect(undoStore.value?.future).toHaveLength(1);
    });

    it('refuses guarded rename and switch without writing when expected state diverges', async () => {
        await executeAppAction({
            type: 'renameTrackAlternative',
            payload: { trackId: 'track-1', alternativeId: 'alt-1', name: 'Verse' },
        });
        mutateCrdtDoc<RootDocument>({
            id: 'root',
            changeFn: (doc) => {
                doc.tracks.tracks[0]!.alternatives[0]!.name = 'Peer Verse';
            },
        });
        trackStore.hydrate();
        expect((await undo({ stepOverConflicts: false })).headConsumed).toBe(false);
        expect(readRawTrack()?.alternatives[0]?.name).toBe('Peer Verse');

        clearUndoHistory();
        await executeAppAction({
            type: 'switchTrackAlternative',
            payload: { trackId: 'track-1', alternativeId: 'alt-2' },
        });
        mutateCrdtDoc<RootDocument>({
            id: 'root',
            changeFn: (doc) => {
                doc.tracks.tracks[0]!.activeAlternativeId = 'alt-1';
            },
        });
        trackStore.hydrate();
        expect((await undo({ stepOverConflicts: false })).headConsumed).toBe(false);
        expect(readRawTrack()?.activeAlternativeId).toBe('alt-1');
    });

    it('steps over a diverged switchTrackAlternative onto the guarded renameTrackAlternative beneath it', async () => {
        await executeAppAction({
            type: 'renameTrackAlternative',
            payload: { trackId: 'track-1', alternativeId: 'alt-1', name: 'Verse' },
        });
        await executeAppAction({
            type: 'switchTrackAlternative',
            payload: { trackId: 'track-1', alternativeId: 'alt-2' },
        });
        mutateCrdtDoc<RootDocument>({
            id: 'root',
            changeFn: (doc) => {
                doc.tracks.tracks[0]!.activeAlternativeId = 'alt-1';
            },
        });
        trackStore.hydrate();

        const result = await undo();
        expect(result.headConsumed).toBe(false);
        expect(readRawTrack()?.activeAlternativeId).toBe('alt-1');
        expect(readRawTrack()?.alternatives[0]?.name).toBe('Main');
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(1);
        expect(notifications.map((entry) => entry.message)).toEqual([
            'Cannot undo "Switch Alternative": project state has changed',
            'Skipped "Switch Alternative": project state has changed; undid "Rename Alternative"',
        ]);
    });

    it('steps over a diverged restoreTrackAlternativeState undo onto the guarded rename beneath it', async () => {
        await executeAppAction({
            type: 'renameTrackAlternative',
            payload: { trackId: 'track-1', alternativeId: 'alt-1', name: 'Verse' },
        });
        await executeAppAction({
            type: 'deleteTrackAlternative',
            payload: { trackId: 'track-1', alternativeId: 'alt-2' },
        });
        mutateCrdtDoc<RootDocument>({
            id: 'root',
            changeFn: (doc) => {
                doc.tracks.tracks[0]!.alternatives.push({ id: 'alt-peer', name: 'Peer', clips: [] });
            },
        });
        trackStore.hydrate();

        const result = await undo();
        expect(result.headConsumed).toBe(false);
        expect(readRawTrack()?.alternatives.map((alt) => alt.id)).toEqual(['alt-1', 'alt-peer']);
        expect(readRawTrack()?.alternatives[0]?.name).toBe('Main');
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(1);
        expect(notifications.map((entry) => entry.message)).toEqual([
            'Cannot undo "Delete Alternative": project state has changed',
            'Skipped "Delete Alternative": project state has changed; undid "Rename Alternative"',
        ]);
    });

    it('commits valid and refuses diverged or invalid trackAlternative actions under requireCompensation', async () => {
        const createRes = await executeAppActionBatch(
            [
                {
                    type: 'createTrackAlternative',
                    payload: { trackId: 'track-1', name: 'Alt 3', duplicateActive: false, alternativeId: 'alt-3' },
                },
            ],
            { requireCompensation: true }
        );
        expect(createRes.status === 'rejected' ? createRes.reason : createRes.status).toBe('committed');

        const renameRes = await executeAppActionBatch(
            [
                {
                    type: 'renameTrackAlternative',
                    payload: { trackId: 'track-1', alternativeId: 'alt-3', name: 'Chorus' },
                },
            ],
            { requireCompensation: true }
        );
        expect(renameRes.status === 'rejected' ? renameRes.reason : renameRes.status).toBe('committed');

        const switchRes = await executeAppActionBatch(
            [{ type: 'switchTrackAlternative', payload: { trackId: 'track-1', alternativeId: 'alt-1' } }],
            { requireCompensation: true }
        );
        expect(switchRes.status === 'rejected' ? switchRes.reason : switchRes.status).toBe('committed');

        const deleteRes = await executeAppActionBatch(
            [{ type: 'deleteTrackAlternative', payload: { trackId: 'track-1', alternativeId: 'alt-3' } }],
            { requireCompensation: true }
        );
        expect(deleteRes.status === 'rejected' ? deleteRes.reason : deleteRes.status).toBe('committed');
        expect(readRawTrack()?.alternatives.map((alt) => alt.id)).toEqual(['alt-1', 'alt-2']);

        await undo();
        expect(readRawTrack()?.alternatives.map((alt) => alt.id)).toEqual(['alt-1', 'alt-2', 'alt-3']);

        const divergedCreate = await executeAppActionBatch(
            [
                {
                    type: 'createTrackAlternative',
                    payload: {
                        trackId: 'track-1',
                        name: 'Bad',
                        duplicateActive: false,
                        alternativeId: 'alt-bad',
                        expectedActiveAlternativeId: 'alt-2',
                    },
                },
            ],
            { requireCompensation: true }
        );
        expect(divergedCreate.status).toBe('conflicted');

        const divergedDelete = await executeAppActionBatch(
            [
                {
                    type: 'deleteTrackAlternative',
                    payload: {
                        trackId: 'track-1',
                        alternativeId: 'alt-1',
                        fallbackAlternativeId: 'alt-missing',
                        expectedActiveAlternativeId: 'alt-1',
                    },
                },
            ],
            { requireCompensation: true }
        );
        expect(divergedDelete.status).toBe('conflicted');

        const emptySwitch = await executeAppActionBatch(
            [{ type: 'switchTrackAlternative', payload: { trackId: 'track-1', alternativeId: '' } }],
            { requireCompensation: true }
        );
        expect(emptySwitch.status).toBe('rejected');
        expect(emptySwitch.status === 'rejected' ? emptySwitch.reason : '').toContain('An alternative ID is required');

        const nonStringRename = {
            type: 'renameTrackAlternative' as const,
            payload: { trackId: 'track-1', alternativeId: 'alt-1', name: 'Placeholder' },
        };
        Reflect.set(nonStringRename.payload, 'name', 42);
        const badRename = await executeAppActionBatch([nonStringRename], { requireCompensation: true });
        expect(badRename.status).toBe('rejected');
        expect(badRename.status === 'rejected' ? badRename.reason : '').toContain('Alternative name must be a string');

        const missingCreate = await executeAppActionBatch(
            [
                {
                    type: 'createTrackAlternative',
                    payload: { trackId: 'missing-track', name: 'X', duplicateActive: false },
                },
            ],
            { requireCompensation: true }
        );
        expect(missingCreate.status).toBe('rejected');
        expect(missingCreate.status === 'rejected' ? missingCreate.reason : '').toContain(
            'Track "missing-track" cannot create alternatives'
        );

        const missingDelete = await executeAppActionBatch(
            [{ type: 'deleteTrackAlternative', payload: { trackId: 'missing-track', alternativeId: 'alt-1' } }],
            { requireCompensation: true }
        );
        expect(missingDelete.status).toBe('rejected');
        expect(missingDelete.status === 'rejected' ? missingDelete.reason : '').toContain(
            'Alternative "alt-1" cannot be deleted on track "missing-track"'
        );
    });
});
