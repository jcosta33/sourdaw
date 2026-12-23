import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    isAppActionAdmissionRefusal,
    isAppActionConflictError,
    resetActionReplayAuthority,
    undo,
} from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    captureProjectRootIdentity,
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    subscribeToCrdtChanges,
} from '#/modules/CrdtDocument/useCases';
import { LEGACY_MIDI_PROBABILITY_SEED, midiStore } from '#/modules/MIDI/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Take } from '../../../models/TakeLane';
import { activeRecordingRef } from '../../../stores/activeRecordingRef';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { type Track, trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { commitRecording } from '../../../useCases/recording/commitRecording';
import { recordingPassTiming } from '../../../useCases/recording/recordingPassTiming';
import { stopRecording } from '../../../useCases/recording/stopRecording';

type RootDocument = { tracks: { tracks: Track[] } };
type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

let notifications: NotifyPayload[] = [];
let unsubscribeNotifications: () => void = () => undefined;

function makeRecordedClip(id: string, trackId = 'rec-track', type: 'audio' | 'midi' = 'audio') {
    const base = {
        id,
        trackId,
        name: `Take ${id}`,
        startBeat: 0,
        endBeat: 4,
        type,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#4a9eff',
        locked: false,
        muted: false,
    };
    if (type === 'audio') {
        return { ...base, audioBufferId: `buf-${id}` };
    }
    return base;
}

function readRawClips(): Track['clips'] {
    flushAutomergeStorageWrites();
    return getCrdtDoc<RootDocument>('root')?.tracks.tracks[0]?.clips ?? [];
}

function resetMidi(): void {
    midiStore.set({
        probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
        notesByClipId: {},
        ccByClipId: {},
        pitchBendByClipId: {},
    });
}

describe('recording conflict guards and batch compensation', () => {
    beforeEach(() => {
        Container.clear();
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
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
        activeRecordingRef.current = [];
        activeRecordingRef.capturedRootIdentity = null;
        activeRecordingRef.midiAdmissions = [];
        activeRecordingRef.passOrigins = new Map();
        activeRecordingRef.overdubTargets = [];
        transportStore.set({ ...defaultTransportState, playheadPosition: 4, isPlaying: false, isRecording: true });
        takeLaneStore.set({ lanes: [] });
        resetMidi();
        trackStore.set({
            tracks: [TrackDummy.create({ id: 'rec-track', kind: 'audio', clips: [] })],
            selectedTrackId: 'rec-track',
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        agentProjectRepairStateStore.set(null);
        recordingPassTiming.retire('rec-stop');
        activeRecordingRef.current = [];
        activeRecordingRef.capturedRootIdentity = null;
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        unsubscribeNotifications();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        resetMidi();
        configureAutomergeStoragePort(null);
        Container.clear();
        removeCrdtDoc('root');
    });

    it('steps over a diverged commitRecording undo onto the earlier commitRecording beneath it', async () => {
        await executeAppAction({ type: 'commitRecording', payload: { clip: makeRecordedClip('rec-1') } });
        await executeAppAction({ type: 'commitRecording', payload: { clip: makeRecordedClip('rec-2') } });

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
        expect(notifications.map((entry) => entry.message)).toEqual([
            'Cannot undo "Record clip "Take rec-2"": project state has changed',
            'Cannot undo "Record clip "Take rec-2"": project state has changed',
            'Skipped "Record clip "Take rec-2"": project state has changed; undid "Record clip "Take rec-1""',
        ]);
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

    it('rejects direct executeAppAction commitRecording on a missing track with AppActionConflictError', async () => {
        const action = {
            type: 'commitRecording' as const,
            payload: { clip: makeRecordedClip('rec-direct', 'missing') },
        };
        let caught: unknown;
        try {
            await executeAppAction(action);
        } catch (error: unknown) {
            caught = error;
        }
        expect(isAppActionConflictError(caught)).toBe(true);
        expect(readRawClips()).toEqual([]);
    });

    it('returns refused from stopRecording, retires pass timing, and emits no error toast when track is deleted before commit', async () => {
        const provisional = { ...makeRecordedClip('rec-stop', 'midi-track', 'midi'), endBeat: 2 };
        trackStore.set({
            tracks: [TrackDummy.create({ id: 'midi-track', kind: 'midi', clips: [] })],
            selectedTrackId: 'midi-track',
            ghostClips: [],
        });
        flushAutomergeStorageWrites();

        const take: Take = {
            id: 'take-stop',
            clipId: 'rec-stop',
            name: 'Take 1',
            startBeat: 0,
            endBeat: 4,
            sourceOffsetBeats: 0,
            selected: true,
        };
        const tx = runWithAutomergeStorageTransaction(undefined, () => {
            recordingPassTiming.begin('rec-stop', 0, () => 1);
            trackStore.set({
                tracks: [TrackDummy.create({ id: 'midi-track', kind: 'midi', clips: [provisional] })],
                selectedTrackId: 'midi-track',
                ghostClips: [],
            });
            recordingPassTiming.stage(take, 1, false);
        });
        if (tx.status !== 'returned') {
            throw tx.error;
        }
        tx.commit();
        flushAutomergeStorageWrites();
        expect(recordingPassTiming.depthSeconds(take, 0, 0)).toBe(1);

        activeRecordingRef.current = ['rec-stop'];
        activeRecordingRef.capturedRootIdentity = captureProjectRootIdentity();

        let deleted = false;
        const unsubscribe = subscribeToCrdtChanges(() => {
            if (deleted) {
                return;
            }
            const raw = getCrdtDoc<RootDocument>('root');
            const clip = raw?.tracks.tracks[0]?.clips.find((candidate) => candidate.id === 'rec-stop');
            if (clip && clip.endBeat === 4) {
                deleted = true;
                mutateCrdtDoc<RootDocument>({
                    id: 'root',
                    changeFn: (doc) => {
                        doc.tracks.tracks = [];
                    },
                });
                trackStore.hydrate();
            }
        });

        try {
            const outcome = await stopRecording(4);
            expect(outcome).toBe('refused');
            expect(notifications.filter((entry) => entry.level === 'error')).toEqual([]);
            expect(() => recordingPassTiming.depthSeconds(take, 0, 0)).toThrow(
                'Recording pass has no captured source timing'
            );
        } finally {
            unsubscribe();
        }
    });

    it('rethrows AppActionAdmissionRefusedError from commitRecording even when the owning track is missing', async () => {
        agentProjectRepairStateStore.set({
            audioGraphValid: false,
            detectedRevision: 'revision-1',
            inspectionAvailable: true,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            repairCandidates: [],
            status: 'repair-required',
        });

        let caught: unknown;
        try {
            await commitRecording(makeRecordedClip('rec-admission', 'missing-track'));
        } catch (error: unknown) {
            caught = error;
        }
        expect(isAppActionAdmissionRefusal(caught)).toBe(true);
    });

    it('rethrows AppActionConflictError from commitRecording when track state is null', async () => {
        const valueSpy = vi.spyOn(trackStore, 'value', 'get').mockReturnValue(null);
        try {
            expect(trackStore.value).toBeNull();

            let caught: unknown;
            try {
                await commitRecording(makeRecordedClip('rec-null-state', 'missing-track'));
            } catch (error: unknown) {
                caught = error;
            }
            expect(isAppActionConflictError(caught)).toBe(true);
        } finally {
            valueSpy.mockRestore();
        }
    });
});
