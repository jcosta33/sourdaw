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

function makeRecordedClip(id: string, trackId = 'rec-track') {
    return {
        id,
        trackId,
        name: `Take ${id}`,
        startBeat: 0,
        endBeat: 4,
        type: 'audio' as const,
        audioBufferId: `buf-${id}`,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#4a9eff',
        locked: false,
        muted: false,
    };
}

function readRawClips(): Track['clips'] {
    flushAutomergeStorageWrites();
    return getCrdtDoc<RootDocument>('root')?.tracks.tracks[0]?.clips ?? [];
}

describe('recording conflict guards and batch compensation', () => {
    beforeEach(() => {
        Container.clear();
        fillActionDispatchRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('recording conflict guards');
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
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        trackStore.set({
            tracks: [TrackDummy.create({ id: 'rec-track', kind: 'audio', clips: [] })],
            selectedTrackId: 'rec-track',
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

    it('steps over a diverged commitRecording undo onto the earlier commitRecording beneath it', async () => {
        await executeAppAction({ type: 'commitRecording', payload: { clip: makeRecordedClip('rec-1') } });
        await executeAppAction({ type: 'commitRecording', payload: { clip: makeRecordedClip('rec-2') } });

        // Collaborator moves rec-2 so discardRecording ownership guard conflicts on undo.
        mutateCrdtDoc<RootDocument>({
            id: 'root',
            changeFn: (doc) => {
                const moved = doc.tracks.tracks[0]!.clips.find((clip) => clip.id === 'rec-2');
                if (moved) {
                    moved.trackId = 'foreign-track';
                }
            },
        });
        trackStore.hydrate();

        const blocked = await undo({ stepOverConflicts: false });
        expect(blocked.headConsumed).toBe(false);
        expect(readRawClips().map((clip) => clip.id)).toEqual(['rec-1', 'rec-2']);
        expect(undoStore.value?.past).toHaveLength(2);

        const stepped = await undo();
        expect(stepped.headConsumed).toBe(false);
        expect(readRawClips().map((clip) => clip.id)).toEqual(['rec-2']);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(1);
        expect(notifications[0]?.message).toContain('project state has changed');
    });

    it('commits valid commitRecording and refuses missing track inside requireCompensation batches', async () => {
        const committed = await executeAppActionBatch(
            [{ type: 'commitRecording', payload: { clip: makeRecordedClip('rec-batch') } }],
            { requireCompensation: true }
        );
        expect(committed.status === 'rejected' ? committed.reason : committed.status).toBe('committed');
        expect(readRawClips().map((clip) => clip.id)).toEqual(['rec-batch']);

        await undo();
        expect(readRawClips()).toEqual([]);

        const missingTrack = await executeAppActionBatch(
            [{ type: 'commitRecording', payload: { clip: makeRecordedClip('rec-orphan', 'missing-track') } }],
            { requireCompensation: true }
        );
        expect(missingTrack.status).toBe('conflicted');
        const reason = missingTrack.status === 'conflicted' ? missingTrack.reason : '';
        expect(reason).toContain('Track "missing-track" does not exist');
    });
});
