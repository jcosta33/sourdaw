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
import { LEGACY_MIDI_PROBABILITY_SEED, midiStore } from '#/modules/MIDI/stores';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { ClipDummy } from '../../../__tests__/ClipDummy';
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

function readRawTracks(): Track[] {
    flushAutomergeStorageWrites();
    return getCrdtDoc<RootDocument>('root')?.tracks.tracks ?? [];
}

describe('patternInstance conflict guards and batch compensation', () => {
    beforeEach(() => {
        Container.clear();
        fillActionDispatchRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('patternInstance conflict guards');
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
        midiStore.set({
            probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
            notesByClipId: { 'src-clip': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'midi-1',
                    kind: 'midi',
                    clips: [
                        ClipDummy.create({
                            id: 'src-clip',
                            trackId: 'midi-1',
                            type: 'midi',
                            startBeat: 0,
                            endBeat: 4,
                        }),
                        ClipDummy.create({
                            id: 'inst-clip',
                            trackId: 'midi-1',
                            type: 'midi',
                            startBeat: 4,
                            endBeat: 8,
                            parentClipId: 'src-clip',
                            overrides: {},
                        }),
                        ClipDummy.create({
                            id: 'sibling-inst',
                            trackId: 'midi-1',
                            type: 'midi',
                            startBeat: 8,
                            endBeat: 12,
                            parentClipId: 'src-clip',
                            overrides: {},
                        }),
                    ],
                }),
            ],
            selectedTrackId: 'midi-1',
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

    it('steps over a diverged detachPatternInstance onto the detachPatternInstance beneath it', async () => {
        await executeAppAction({ type: 'detachPatternInstance', payload: { clipId: 'sibling-inst' } });
        await executeAppAction({ type: 'detachPatternInstance', payload: { clipId: 'inst-clip' } });

        // Collaborator relinks the detached clip so restorePatternInstanceLink diverges.
        mutateCrdtDoc<RootDocument>({
            id: 'root',
            changeFn: (doc) => {
                const clip = doc.tracks.tracks[0]!.clips.find((candidate) => candidate.id === 'inst-clip');
                if (clip) {
                    clip.parentClipId = 'peer-parent';
                }
            },
        });
        trackStore.hydrate();

        const result = await undo();
        expect(result.headConsumed).toBe(false);
        expect(readRawTracks()[0]?.clips.find((clip) => clip.id === 'sibling-inst')?.parentClipId).toBe('src-clip');
        expect(readRawTracks()[0]?.clips.find((clip) => clip.id === 'inst-clip')?.parentClipId).toBe('peer-parent');
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(1);
        expect(notifications.map((entry) => entry.message)).toEqual([
            'Cannot undo "Detach Pattern Instance": project state has changed',
            'Skipped "Detach Pattern Instance": project state has changed; undid "Detach Pattern Instance"',
        ]);
    });

    it('commits valid create/detach under requireCompensation and refuses invalid targets with domain refusal', async () => {
        const created = await executeAppActionBatch(
            [
                {
                    type: 'createPatternInstance',
                    payload: {
                        sourceClipId: 'src-clip',
                        targetTrackId: 'midi-1',
                        startBeat: 16,
                        targetClipId: 'batch-inst',
                    },
                },
            ],
            { requireCompensation: true }
        );
        expect(created.status === 'rejected' ? created.reason : created.status).toBe('committed');

        const detached = await executeAppActionBatch(
            [{ type: 'detachPatternInstance', payload: { clipId: 'batch-inst' } }],
            { requireCompensation: true }
        );
        expect(detached.status === 'rejected' ? detached.reason : detached.status).toBe('committed');

        await undo();
        expect(readRawTracks()[0]?.clips.find((clip) => clip.id === 'batch-inst')?.parentClipId).toBe('src-clip');

        const invalidCreate = await executeAppActionBatch(
            [
                {
                    type: 'createPatternInstance',
                    payload: {
                        sourceClipId: 'missing-source',
                        targetTrackId: 'midi-1',
                        startBeat: 20,
                        targetClipId: 'bad-inst',
                    },
                },
            ],
            { requireCompensation: true }
        );
        expect(invalidCreate.status).toBe('rejected');
        const createReason = invalidCreate.status === 'rejected' ? invalidCreate.reason : '';
        expect(createReason).toContain('Clip "missing-source" does not exist');

        const invalidDetach = await executeAppActionBatch(
            [{ type: 'detachPatternInstance', payload: { clipId: 'missing-clip' } }],
            { requireCompensation: true }
        );
        expect(invalidDetach.status).toBe('rejected');
        const detachReason = invalidDetach.status === 'rejected' ? invalidDetach.reason : '';
        expect(detachReason).toContain('Clip "missing-clip" does not exist');
    });

    it('conflicts on diverged createPatternInstance redo and keeps the redo entry', async () => {
        await executeAppAction({
            type: 'createPatternInstance',
            payload: {
                sourceClipId: 'src-clip',
                targetTrackId: 'midi-1',
                startBeat: 16,
                targetClipId: 'redo-inst',
            },
        });
        expect((await undo()).headConsumed).toBe(true);
        expect(readRawTracks()[0]?.clips.some((clip) => clip.id === 'redo-inst')).toBe(false);

        mutateCrdtDoc<RootDocument>({
            id: 'root',
            changeFn: (doc) => {
                doc.tracks.tracks[0]!.frozen = true;
            },
        });
        trackStore.hydrate();

        await redo();
        expect(readRawTracks()[0]?.clips.some((clip) => clip.id === 'redo-inst')).toBe(false);
        expect(undoStore.value?.future).toHaveLength(1);
    });

    it('refuses detachPatternInstance when the link diverges between describe and execute', async () => {
        const action = { type: 'detachPatternInstance' as const, payload: { clipId: 'inst-clip' } };
        const handler = getArrangementHandlers().detachPatternInstance;
        expect(handler.describe(action).inverseAction).not.toBeNull();

        mutateCrdtDoc<RootDocument>({
            id: 'root',
            changeFn: (doc) => {
                const clip = doc.tracks.tracks[0]!.clips.find((candidate) => candidate.id === 'inst-clip');
                if (clip) {
                    clip.parentClipId = 'peer-parent';
                }
            },
        });
        trackStore.hydrate();

        expect(handler.execute(action)).toEqual({ status: 'conflict' });
        expect(readRawTracks()[0]?.clips.find((clip) => clip.id === 'inst-clip')?.parentClipId).toBe('peer-parent');
    });

    it('refuses restorePatternInstanceLink inside a diverged batch with conflict', async () => {
        const result = await executeAppActionBatch([
            {
                type: 'restorePatternInstanceLink',
                payload: {
                    clipId: 'inst-clip',
                    trackId: 'midi-1',
                    expected: { parentClipId: { present: false }, overrides: { present: false } },
                    replacement: {
                        parentClipId: { present: true, value: 'src-clip' },
                        overrides: { present: false },
                    },
                },
            },
        ]);
        expect(result.status).toBe('conflicted');
        expect(readRawTracks()[0]?.clips.find((clip) => clip.id === 'inst-clip')?.parentClipId).toBe('src-clip');
    });
});
