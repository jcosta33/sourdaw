import { clone as cloneAutomergeDoc, load, save } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    DOC_PREFIX_ROOT,
    captureProjectRootIdentity,
    createCrdtDoc,
    getCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    resetCrdtProjectAuthority,
    transactSnapshot,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { transportStore } from '#/modules/Transport/stores';
import { projectAudioLoopPassSegments } from '#/utils/audioSourceTime';
import { type ConfirmPayload, type NotifyPayload, type PromptPayload } from '#/utils/Notification/notificationEventBus';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { createTake, createTakeLane, type CompRegion, type Take } from '../../../models/TakeLane';
import { type Clip } from '../../../models/Track';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { captureRetiredTakeLanes } from '../../../useCases/comping/captureRetiredTakeLanes';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { commitRecording } from '../../../useCases/recording/commitRecording';
import { recordingPassTiming } from '../../../useCases/recording/recordingPassTiming';
import { stageRecordingTake } from '../../../useCases/recording/stageRecordingTake';
import { startRecording } from '../../../useCases/recording/startRecording';
import { stopRecording } from '../../../useCases/recording/stopRecording';
import { updateTrack } from '../../../useCases/updateTrack';

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
    fillAudioEngineToken();
});

const TRACK_ID = 'track-audio';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

function clipIds(trackId = TRACK_ID): string[] {
    return (trackStore.value?.tracks.find((track) => track.id === trackId)?.clips ?? []).map((clip) => clip.id);
}

function takeRefs(): { id: string; clipId: string }[] {
    return (takeLaneStore.value?.lanes ?? []).flatMap((lane) =>
        lane.takes.map((take) => ({ id: take.id, clipId: take.clipId }))
    );
}

beforeEach(async () => {
    const [{ createEventBus }, { setNotificationEventBus }] = await Promise.all([
        import('#/infra/events/createEventBus'),
        import('#/utils/Notification/notificationEventBus'),
    ]);
    setNotificationEventBus(createEventBus<NotificationEvents>());
});

function takeEndsFor(clipId: string): number[] {
    return (takeLaneStore.value?.lanes ?? []).flatMap((lane) =>
        lane.takes.filter((take) => take.clipId === clipId).map((take) => take.endBeat)
    );
}

function takeBoundsFor(clipId: string): number[][] {
    return (takeLaneStore.value?.lanes ?? []).flatMap((lane) =>
        lane.takes.filter((take) => take.clipId === clipId).map((take) => [take.startBeat, take.endBeat])
    );
}

function laneIds(): string[] {
    return (takeLaneStore.value?.lanes ?? []).map((lane) => lane.id);
}

function findClip(clipId: string): Clip | undefined {
    return trackStore.value?.tracks.flatMap((track) => track.clips).find((clip) => clip.id === clipId);
}

function rawTakeLaneState() {
    return getCrdtDoc<{ takeLanes: NonNullable<typeof takeLaneStore.value> }>('root')?.takeLanes.lanes;
}

function rawTrackState() {
    return getCrdtDoc<{ tracks: NonNullable<typeof trackStore.value> }>('root')?.tracks.tracks;
}

/**
 * Issue #4439 slice 1 end to end: one recording gesture commits the recorded
 * clip, its placement, and its take-lane membership as ONE entry through the
 * owning command path. The real handlers and undo machinery run — the recorder,
 * the commit action, and the replay are all production code, so a history
 * assertion on store state alone would not prove the split is closed.
 */
describe('recording gesture commit (issue #4439)', () => {
    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('recording gesture commit integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        trackStore.set({
            tracks: [TrackDummy.create({ id: TRACK_ID, kind: 'audio', armed: true, clips: [] })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        takeLaneStore.set({ lanes: [] });
        transportStore.set({ ...transportStore.value!, playheadPosition: 4 });
    });

    afterEach(() => {
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('commits a successful capture as exactly one action entry', async () => {
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        flushAutomergeStorageWrites();

        await commitRecording({ ...provisional, audioBufferId: 'rec-buffer-1', startBeat: 4, endBeat: 6 });
        flushAutomergeStorageWrites();

        const past = undoHistoryStore.value?.past ?? [];
        expect(past).toHaveLength(1);
        const entry = past[0];
        if (entry?.kind !== 'action') {
            throw new Error('expected exactly one action history entry');
        }
        expect(entry.action.type).toBe('commitRecording');
        expect(entry.inverseAction?.type).toBe('discardRecording');
        expect(entry.redoAction?.type).toBe('restoreRecording');
    });

    it('refuses a moved root before captured-pass placement changes projected or durable takes', async () => {
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        stageRecordingTake({
            trackId: TRACK_ID,
            clipId: provisional.id,
            name: 'Pass 2',
            startBeat: 4,
            endBeat: 8,
            sourceOffsetBeats: 0,
        });
        flushAutomergeStorageWrites();
        const before = JSON.stringify({
            document: getCrdtDoc('root'),
            tracks: trackStore.value,
            lanes: takeLaneStore.value,
            history: undoHistoryStore.value,
        });

        await expect(
            commitRecording(
                { ...provisional, audioBufferId: 'rec-buffer-1', endBeat: 8 },
                {
                    provisionalStartBeat: 4,
                    mediaOriginSeconds: 2,
                    sourceContextOriginSeconds: 2,
                    sourceDurationSeconds: 2,
                },
                { shouldExecute: () => false }
            )
        ).rejects.toMatchObject({
            name: 'RecordingRootMovedRefusal',
            message: 'Recording commit was refused by its execution guard',
        });

        expect(
            JSON.stringify({
                document: getCrdtDoc('root'),
                tracks: trackStore.value,
                lanes: takeLaneStore.value,
                history: undoHistoryStore.value,
            })
        ).toBe(before);
    });

    it('refuses a captured commit after its real snapshot wait when the root moves', async () => {
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        stageRecordingTake({
            trackId: TRACK_ID,
            clipId: provisional.id,
            name: 'Pass 2',
            startBeat: 4,
            endBeat: 8,
            sourceOffsetBeats: 0,
        });
        flushAutomergeStorageWrites();
        const capturedRoot = captureProjectRootIdentity();
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const transaction = transactSnapshot(async () => {
            started.resolve();
            await release.promise;
        });
        await started.promise;

        const committing = commitRecording(
            { ...provisional, audioBufferId: 'rec-buffer-1', endBeat: 8 },
            { provisionalStartBeat: 4, mediaOriginSeconds: 2, sourceContextOriginSeconds: 2, sourceDurationSeconds: 2 },
            { shouldExecute: () => captureProjectRootIdentity() === capturedRoot }
        );
        const root = getCrdtDoc(DOC_PREFIX_ROOT);
        if (!root) {
            release.resolve();
            await transaction;
            throw new Error('expected the recording root');
        }
        replaceCrdtDoc({ id: DOC_PREFIX_ROOT, doc: cloneAutomergeDoc(root) });
        const successor = JSON.stringify({
            document: getCrdtDoc(DOC_PREFIX_ROOT),
            tracks: trackStore.value,
            lanes: takeLaneStore.value,
            history: undoHistoryStore.value,
        });

        const refusal = expect(committing).rejects.toMatchObject({
            name: 'RecordingRootMovedRefusal',
            message: 'Recording commit was refused by its execution guard',
        });
        release.resolve();
        await transaction;
        await refusal;
        expect(
            JSON.stringify({
                document: getCrdtDoc(DOC_PREFIX_ROOT),
                tracks: trackStore.value,
                lanes: takeLaneStore.value,
                history: undoHistoryStore.value,
            })
        ).toBe(successor);
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);
    });

    it('removes the clip, its placement, and its take membership on one undo, and restores the same identities on redo', async () => {
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        flushAutomergeStorageWrites();
        const recordedTakeId = takeRefs()[0]?.id;
        expect(recordedTakeId).toBeTruthy();

        await commitRecording({ ...provisional, audioBufferId: 'rec-buffer-1', startBeat: 4, endBeat: 6 });
        flushAutomergeStorageWrites();
        expect(clipIds()).toEqual([provisional.id]);
        expect(takeRefs()).toEqual([{ id: recordedTakeId, clipId: provisional.id }]);

        await undo();
        flushAutomergeStorageWrites();
        expect(clipIds()).toEqual([]);
        expect(takeRefs()).toEqual([]);
        expect(laneIds()).toEqual([]);

        await redo();
        flushAutomergeStorageWrites();
        expect(findClip(provisional.id)).toMatchObject({
            id: provisional.id,
            startBeat: 4,
            endBeat: 6,
            audioBufferId: 'rec-buffer-1',
        });
        expect(takeRefs()).toEqual([{ id: recordedTakeId, clipId: provisional.id }]);
    });

    // The ordinary audio terminal commits buffer truth: a 0.125 s capture is
    // 0.25 beats at the default 120 BPM, inside the one-beat minimum the live
    // stop gives the clip and its take. Letting that short end overwrite the
    // floored live state would leave the take outlasting its own clip (#4994),
    // so the durable write and the entry's redo must both carry the floored end.
    it('commits a short capture at the one-beat minimum its take took, and restores that end on redo', async () => {
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        flushAutomergeStorageWrites();
        const recordedTakeId = takeRefs()[0]?.id;
        expect(recordedTakeId).toBeTruthy();

        // The user-facing stop closes the gesture — the live clip and its take
        // take start + 1 — and the capture terminal then commits the buffer's
        // own 0.25-beat end over that state.
        await stopRecording(4.25);
        flushAutomergeStorageWrites();
        expect(findClip(provisional.id)).toMatchObject({ startBeat: 4, endBeat: 5 });
        expect(takeEndsFor(provisional.id)).toEqual([5]);

        await commitRecording({ ...provisional, audioBufferId: 'rec-buffer-1', startBeat: 4, endBeat: 4.25 });
        flushAutomergeStorageWrites();
        expect(findClip(provisional.id)).toMatchObject({ startBeat: 4, endBeat: 5 });
        expect(takeEndsFor(provisional.id)).toEqual([5]);

        await undo();
        flushAutomergeStorageWrites();
        expect(clipIds()).toEqual([]);

        await redo();
        flushAutomergeStorageWrites();
        expect(findClip(provisional.id)).toMatchObject({ id: provisional.id, startBeat: 4, endBeat: 5 });
        expect(takeRefs()).toEqual([{ id: recordedTakeId, clipId: provisional.id }]);
        expect(takeEndsFor(provisional.id)).toEqual([5]);
    });

    it('keeps stored physical source zeros in the committed clip, saved redo, and reloaded binary', async () => {
        transportStore.set({ ...transportStore.value!, tempo: 120 });
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional audio clip');
        }
        expect(provisional.audioOffsetSeconds).toBeUndefined();
        expect(provisional.audioUnwrappedOffsetSeconds).toBeUndefined();
        updateTrack(TRACK_ID, (track) => ({
            ...track,
            clips: track.clips.map((clip) => {
                if (clip.id !== provisional.id) {
                    return clip;
                }
                return {
                    ...clip,
                    audioBufferId: 'stale-buffer',
                    audioOffsetBeats: 1,
                    audioOffsetSeconds: 0,
                    audioUnwrappedOffsetSeconds: 0,
                };
            }),
        }));
        flushAutomergeStorageWrites();
        await stopRecording(4.25);
        flushAutomergeStorageWrites();
        const stagedTake = takeLaneStore.value?.lanes
            .flatMap((lane) => lane.takes)
            .find((take) => take.clipId === provisional.id);
        if (!stagedTake) {
            throw new Error('expected a staged recording take');
        }
        expect(stagedTake).toMatchObject({ startBeat: 4, endBeat: 5 });

        await commitRecording({ ...provisional, audioBufferId: 'rec-buffer-1', endBeat: 4.25 });
        flushAutomergeStorageWrites();
        const [entry] = undoHistoryStore.value?.past ?? [];
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        if (entry?.kind !== 'action' || entry.redoAction?.type !== 'restoreRecording') {
            throw new Error('expected one recorded action with explicit restoration');
        }
        const expected = {
            id: provisional.id,
            trackId: TRACK_ID,
            audioBufferId: 'rec-buffer-1',
            audioOffsetBeats: 1,
            audioOffsetSeconds: 0,
            audioUnwrappedOffsetSeconds: 0,
            startBeat: 4,
            endBeat: 5,
        };
        const rawClip = () =>
            getCrdtDoc<{ tracks: NonNullable<typeof trackStore.value> }>('root')?.tracks.tracks[0]?.clips.find(
                (clip) => clip.id === provisional.id
            );
        const assertRecordedClip = () => {
            const stored = findClip(provisional.id);
            if (!stored) {
                throw new Error('expected a committed audio clip');
            }
            expect(stored).toMatchObject(expected);
            expect(rawClip()).toMatchObject(expected);
            for (const clip of [stored, rawClip()]) {
                expect(clip).not.toHaveProperty('audioLoopStartSeconds');
                expect(clip).not.toHaveProperty('audioLoopPassEntrySeconds');
                expect(clip).not.toHaveProperty('audioLoopPassOriginBeat');
            }
            const segment = projectAudioLoopPassSegments({
                clip: stored,
                loopLengthBeats: 1,
                iterationStartBeat: 4,
                iterationEndBeat: 5,
                stretchRatio: 1,
                tempoAtClipStart: 120,
                secondsAtBeat: (beat) => beat / 2,
            })[0];
            if (!segment) {
                throw new Error('expected an audible source segment');
            }
            // A beat-only fallback would start at frame 24,000 at 120 BPM.
            expect(Math.round(segment.sourceStartSeconds * 48_000)).toBe(0);
        };
        assertRecordedClip();
        expect(entry.redoAction.payload.clip).toMatchObject(expected);
        expect(entry.redoAction.payload.clip).toEqual(findClip(provisional.id));
        expect(entry.redoAction.payload.clip).not.toHaveProperty('audioLoopStartSeconds');

        await undo();
        flushAutomergeStorageWrites();
        expect(findClip(provisional.id)).toBeUndefined();
        expect(rawClip()).toBeUndefined();
        expect(takeRefs()).toEqual([]);

        await redo();
        flushAutomergeStorageWrites();
        assertRecordedClip();
        expect(takeLaneStore.value?.lanes.flatMap((lane) => lane.takes)).toEqual([stagedTake]);
        expect(
            getCrdtDoc<{ takeLanes: NonNullable<typeof takeLaneStore.value> }>('root')?.takeLanes.lanes.flatMap(
                (lane) => lane.takes
            )
        ).toEqual([stagedTake]);

        const saved = save(getCrdtDoc('root')!);
        replaceCrdtDoc({ id: 'root', doc: load(saved) });
        projectCrdtToStores({ resetProjections: true });
        assertRecordedClip();
        expect(takeLaneStore.value?.lanes.flatMap((lane) => lane.takes)).toEqual([stagedTake]);
    });

    it('keeps a pre-existing take lane and its unrelated take through undo and redo', async () => {
        const unrelatedClip: Clip = {
            id: 'clip-other',
            trackId: TRACK_ID,
            name: 'Other',
            startBeat: 0,
            endBeat: 4,
            type: 'audio',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '',
            locked: false,
            muted: false,
        };
        trackStore.set({
            tracks: [TrackDummy.create({ id: TRACK_ID, kind: 'audio', armed: true, clips: [unrelatedClip] })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const unrelatedTake = createTake('clip-other', 'Take 1', 0, 4);
        takeLaneStore.set({ lanes: [{ ...createTakeLane(TRACK_ID), takes: [unrelatedTake] }] });
        flushAutomergeStorageWrites();

        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        flushAutomergeStorageWrites();
        const recordedTakeId = takeRefs().find((take) => take.clipId === provisional.id)?.id;
        expect(recordedTakeId).toBeTruthy();

        await commitRecording({ ...provisional, audioBufferId: 'rec-buffer-1', startBeat: 4, endBeat: 6 });
        flushAutomergeStorageWrites();
        expect(takeRefs()).toEqual([
            { id: unrelatedTake.id, clipId: 'clip-other' },
            { id: recordedTakeId, clipId: provisional.id },
        ]);

        await undo();
        flushAutomergeStorageWrites();
        expect(clipIds()).toEqual(['clip-other']);
        expect(takeRefs()).toEqual([{ id: unrelatedTake.id, clipId: 'clip-other' }]);
        expect(laneIds()).toHaveLength(1);

        await redo();
        flushAutomergeStorageWrites();
        expect(takeRefs()).toEqual([
            { id: unrelatedTake.id, clipId: 'clip-other' },
            { id: recordedTakeId, clipId: provisional.id },
        ]);
    });

    it('commits nothing for a capture that never completes', async () => {
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        flushAutomergeStorageWrites();

        expect(undoHistoryStore.value).not.toBeNull();
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);

        // Undo has no entry to replay, so the provisional clip stands exactly as
        // the recorder left it — an incomplete capture never becomes a replayable
        // entry, and the failure path retires it through `removeClip` instead.
        await undo();
        flushAutomergeStorageWrites();
        expect(clipIds()).toEqual([provisional.id]);
    });

    it('removes and restores every take the one gesture captured', async () => {
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        // A loop wrap stages another take for the same clip inside the same
        // gesture; the one commit owns both.
        stageRecordingTake({
            trackId: TRACK_ID,
            clipId: provisional.id,
            name: 'Take 2',
            startBeat: 0,
            endBeat: 4,
            sourceOffsetBeats: 0,
        });
        flushAutomergeStorageWrites();
        const recordedTakeIds = takeRefs().map((take) => take.id);
        expect(recordedTakeIds).toHaveLength(2);

        await commitRecording({ ...provisional, audioBufferId: 'rec-buffer-1', startBeat: 4, endBeat: 6 });
        flushAutomergeStorageWrites();
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(1);

        await undo();
        flushAutomergeStorageWrites();
        expect(takeRefs()).toEqual([]);
        expect(laneIds()).toEqual([]);

        await redo();
        flushAutomergeStorageWrites();
        expect(takeRefs().map((take) => take.id)).toEqual(recordedTakeIds);
    });

    it('keeps a take and comp edits that land after the recording commit through undo and redo', async () => {
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        stageRecordingTake({
            trackId: TRACK_ID,
            clipId: provisional.id,
            name: 'Take 2',
            startBeat: 0,
            endBeat: 4,
            sourceOffsetBeats: 0,
        });
        flushAutomergeStorageWrites();
        const recordedTakeIds = takeRefs().map((take) => take.id);
        expect(recordedTakeIds).toHaveLength(2);
        const [stagedLane] = takeLaneStore.value?.lanes ?? [];
        if (!stagedLane) {
            throw new Error('expected a staged recording take lane');
        }
        takeLaneStore.set({
            lanes: [
                {
                    ...stagedLane,
                    activeCompRegions: [{ startBeat: 0, endBeat: 1, takeId: recordedTakeIds[0]! }],
                },
            ],
        });
        flushAutomergeStorageWrites();

        await commitRecording({ ...provisional, audioBufferId: 'rec-buffer-1', startBeat: 4, endBeat: 6 });
        flushAutomergeStorageWrites();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        const [entry] = undoHistoryStore.value?.past ?? [];
        if (entry?.kind !== 'action') {
            throw new Error('expected one recording gesture entry');
        }
        const gestureEntryId = entry.id;

        const [committedLane] = takeLaneStore.value?.lanes ?? [];
        if (!committedLane || committedLane.takes.length !== 2) {
            throw new Error('expected the committed recording lane');
        }
        // A peer writes another take on the same clip after the commit, then
        // comps across the recorded and the peer take with new spans and a
        // source payload. The undo owns removing all of it; the redo has to
        // replay what the removal actually retired, not only what the commit
        // saw.
        const peerTake: Take = {
            ...createTake(provisional.id, 'Peer pass after commit', 6, 10, 5),
            selected: true,
            recordingPassIndex: 3,
        };
        const editedRegions: CompRegion[] = [
            {
                startBeat: 0,
                endBeat: 3,
                takeId: recordedTakeIds[0]!,
                audioSource: {
                    startBeat: 0,
                    audioOffsetSeconds: 0.5,
                    audioLoopStartSeconds: 0,
                    audioLoopPassEntrySeconds: 0.25,
                    audioLoopPassOriginBeat: 0,
                    loopOriginBeat: 0,
                    loopLength: 4,
                },
            },
            { startBeat: 3, endBeat: 6, takeId: peerTake.id },
            { startBeat: 6, endBeat: 10, takeId: recordedTakeIds[1]! },
        ];
        takeLaneStore.set({
            lanes: [
                {
                    ...committedLane,
                    takes: [...committedLane.takes, peerTake],
                    activeCompRegions: editedRegions,
                },
            ],
        });
        flushAutomergeStorageWrites();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(rawTakeLaneState()?.flatMap((lane) => lane.takes.map((take) => take.id))).toEqual([
            ...recordedTakeIds,
            peerTake.id,
        ]);
        expect(rawTakeLaneState()?.[0]?.activeCompRegions).toEqual(editedRegions);

        const expectedTracks = structuredClone(trackStore.value?.tracks);
        const expectedLanes = structuredClone(takeLaneStore.value?.lanes);
        expect(expectedLanes).toHaveLength(1);
        expect(expectedLanes?.[0]?.takes.map((take) => take.id)).toEqual([...recordedTakeIds, peerTake.id]);
        expect(expectedLanes?.[0]?.takes.find((take) => take.id === peerTake.id)).toEqual(peerTake);
        expect(expectedLanes?.[0]?.activeCompRegions).toEqual(editedRegions);
        expect(rawTakeLaneState()).toEqual(expectedLanes);

        await undo();
        flushAutomergeStorageWrites();
        expect(clipIds()).toEqual([]);
        expect(takeRefs()).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expect(rawTakeLaneState()).toEqual([]);
        expect(rawTrackState()?.flatMap((track) => track.clips)).toEqual([]);
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        expect(undoHistoryStore.value?.future[0]?.id).toBe(gestureEntryId);

        await redo();
        flushAutomergeStorageWrites();
        expect(takeRefs()).toEqual([...recordedTakeIds, peerTake.id].map((id) => ({ id, clipId: provisional.id })));
        expect(takeLaneStore.value?.lanes).toEqual(expectedLanes);
        expect(rawTakeLaneState()).toEqual(expectedLanes);
        expect(trackStore.value?.tracks).toEqual(expectedTracks);
        expect(rawTrackState()).toEqual(expectedTracks);
        expect(undoHistoryStore.value?.future).toEqual([]);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        const [redone] = undoHistoryStore.value?.past ?? [];
        expect(redone?.id).toBe(gestureEntryId);
        if (redone?.kind !== 'action') {
            throw new Error('expected the same recording gesture entry');
        }
        expect(redone.action.type).toBe('commitRecording');
        expect(redone.inverseAction?.type).toBe('discardRecording');
        expect(redone.redoAction?.type).toBe('restoreRecording');
    });

    it('still replays a legacy recording entry whose inverse names only the clip', async () => {
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        stageRecordingTake({
            trackId: TRACK_ID,
            clipId: provisional.id,
            name: 'Take 2',
            startBeat: 0,
            endBeat: 4,
            sourceOffsetBeats: 0,
        });
        flushAutomergeStorageWrites();
        const recordedTakeIds = takeRefs().map((take) => take.id);
        expect(recordedTakeIds).toHaveLength(2);

        await commitRecording({ ...provisional, audioBufferId: 'rec-buffer-1', startBeat: 4, endBeat: 6 });
        flushAutomergeStorageWrites();
        const [entry] = undoHistoryStore.value?.past ?? [];
        if (entry?.kind !== 'action' || entry.redoAction?.type !== 'restoreRecording') {
            throw new Error('expected one explicit recording redo');
        }
        const legacyEntry = {
            ...entry,
            // A pre-change entry carries the commit-time take capture on its
            // redo only; its inverse names the clip and nothing else.
            inverseAction: { type: 'discardRecording' as const, payload: { clipId: provisional.id } },
            redoAction: {
                type: 'restoreRecording' as const,
                payload: {
                    ...entry.redoAction.payload,
                    retiredTakeLanes: captureRetiredTakeLanes([provisional.id]),
                },
            },
        };
        undoHistoryStore.set({ past: [legacyEntry], future: [] });
        const expectedTracks = structuredClone(trackStore.value?.tracks);
        const expectedLanes = structuredClone(takeLaneStore.value?.lanes);

        await undo();
        flushAutomergeStorageWrites();
        expect(clipIds()).toEqual([]);
        expect(takeRefs()).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expect(rawTakeLaneState()).toEqual([]);

        await redo();
        flushAutomergeStorageWrites();
        expect(takeRefs().map((take) => take.id)).toEqual(recordedTakeIds);
        expect(takeLaneStore.value?.lanes).toEqual(expectedLanes);
        expect(rawTakeLaneState()).toEqual(expectedLanes);
        expect(trackStore.value?.tracks).toEqual(expectedTracks);
        expect(rawTrackState()).toEqual(expectedTracks);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(undoHistoryStore.value?.future).toEqual([]);
    });

    it('commits an armed MIDI take as exactly one action entry when the recording stops', async () => {
        trackStore.set({
            tracks: [TrackDummy.create({ id: TRACK_ID, kind: 'midi', armed: true, clips: [] })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        takeLaneStore.set({ lanes: [] });

        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        // A loop wrap stages another take for the same clip inside the same
        // gesture; the one commit must own both.
        stageRecordingTake({
            trackId: TRACK_ID,
            clipId: provisional.id,
            name: 'Take 2',
            startBeat: 0,
            endBeat: 4,
            sourceOffsetBeats: 0,
        });
        flushAutomergeStorageWrites();
        const recordedTakeIds = takeRefs().map((take) => take.id);
        expect(recordedTakeIds).toHaveLength(2);
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);

        // The takes and the clip commit here. The recorded NOTES stay the MIDI
        // module's own actions, which this slice leaves alone.
        await stopRecording(8);
        flushAutomergeStorageWrites();
        // A MIDI clip stays on its record point, whatever span its passes name.
        const committedMidiClip = { id: provisional.id, startBeat: 4, endBeat: 8, type: 'midi' };

        const past = undoHistoryStore.value?.past ?? [];
        expect(past).toHaveLength(1);
        const entry = past[0];
        if (entry?.kind !== 'action') {
            throw new Error('expected exactly one action history entry');
        }
        expect(entry.action.type).toBe('commitRecording');
        expect(findClip(provisional.id)).toMatchObject(committedMidiClip);

        await undo();
        flushAutomergeStorageWrites();
        expect(clipIds()).toEqual([]);
        expect(takeRefs()).toEqual([]);
        expect(laneIds()).toEqual([]);

        await redo();
        flushAutomergeStorageWrites();
        expect(findClip(provisional.id)).toMatchObject(committedMidiClip);
        expect(takeRefs().map((take) => take.id)).toEqual(recordedTakeIds);
    });

    it('gives consecutive MIDI recording passes on one track distinct default names across commit, undo and redo', async () => {
        trackStore.set({
            tracks: [TrackDummy.create({ id: TRACK_ID, kind: 'midi', armed: true, clips: [] })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        takeLaneStore.set({ lanes: [] });
        transportStore.set({ ...transportStore.value!, overdubEnabled: false, isLooping: false });

        for (const startBeat of [4, 16, 32]) {
            const [provisional] = startRecording(startBeat);
            if (!provisional) {
                throw new Error('expected a provisional MIDI recording clip');
            }
            flushAutomergeStorageWrites();
            await stopRecording(startBeat + 4);
            flushAutomergeStorageWrites();
        }

        const recordedClips = () =>
            (trackStore.value?.tracks.find((track) => track.id === TRACK_ID)?.clips ?? [])
                .slice()
                .sort((a, b) => a.startBeat - b.startBeat);
        expect(recordedClips().map((clip) => [clip.name, clip.startBeat])).toEqual([
            ['Recording 1', 4],
            ['Recording 2', 16],
            ['Recording 3', 32],
        ]);

        // A musician's rename survives later recordings and the surviving highest
        // default number advances the next one without colliding.
        const second = recordedClips().find((clip) => clip.name === 'Recording 2');
        if (!second) {
            throw new Error('expected Recording 2 on the track');
        }
        updateTrack(TRACK_ID, (track) => ({
            ...track,
            clips: track.clips.map((clip) => (clip.id === second.id ? { ...clip, name: 'Chorus Hook' } : clip)),
        }));
        flushAutomergeStorageWrites();

        const [fourth] = startRecording(48);
        if (!fourth) {
            throw new Error('expected a fourth provisional MIDI recording clip');
        }
        flushAutomergeStorageWrites();
        await stopRecording(52);
        flushAutomergeStorageWrites();

        const expectedNamedPlacements = [
            ['Recording 1', 4],
            ['Chorus Hook', 16],
            ['Recording 3', 32],
            ['Recording 4', 48],
        ];
        expect(recordedClips().map((clip) => [clip.name, clip.startBeat])).toEqual(expectedNamedPlacements);

        await undo();
        flushAutomergeStorageWrites();
        expect(recordedClips().map((clip) => [clip.name, clip.startBeat])).toEqual([
            ['Recording 1', 4],
            ['Chorus Hook', 16],
            ['Recording 3', 32],
        ]);

        await redo();
        flushAutomergeStorageWrites();
        expect(recordedClips().map((clip) => [clip.name, clip.startBeat])).toEqual(expectedNamedPlacements);
    });

    it('commits one entry per armed track result when an audio and a MIDI track are armed together', async () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: TRACK_ID, kind: 'audio', armed: true, clips: [] }),
                TrackDummy.create({ id: 'track-midi', kind: 'midi', armed: true, clips: [] }),
            ],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        takeLaneStore.set({ lanes: [] });

        const clips = startRecording(4);
        expect(clips).toHaveLength(2);
        flushAutomergeStorageWrites();
        // Neither arm's take callback writes history: one clip each, no entries yet.
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);

        // The MIDI result commits at stop, the audio result at its capture terminal.
        await stopRecording(8);
        flushAutomergeStorageWrites();
        expect(
            (undoHistoryStore.value?.past ?? []).map((entry) =>
                entry.kind === 'action' ? entry.action.type : entry.kind
            )
        ).toEqual(['commitRecording']);

        const audioClip = clips.find((clip) => clip.type === 'audio');
        if (!audioClip) {
            throw new Error('expected an audio recording clip');
        }
        await commitRecording({ ...audioClip, audioBufferId: 'rec-buffer-1', startBeat: 4, endBeat: 6 });
        flushAutomergeStorageWrites();
        expect(
            (undoHistoryStore.value?.past ?? []).map((entry) =>
                entry.kind === 'action' ? entry.action.type : entry.kind
            )
        ).toEqual(['commitRecording', 'commitRecording']);

        await undo();
        await undo();
        flushAutomergeStorageWrites();
        expect(clipIds(TRACK_ID)).toEqual([]);
        expect(clipIds('track-midi')).toEqual([]);
        expect(takeRefs()).toEqual([]);
        expect(laneIds()).toEqual([]);
    });

    it('keeps an unrelated clip added after the undo when the recording is redone', async () => {
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        flushAutomergeStorageWrites();
        await commitRecording({ ...provisional, audioBufferId: 'rec-buffer-1', startBeat: 4, endBeat: 6 });
        flushAutomergeStorageWrites();

        await undo();
        flushAutomergeStorageWrites();
        const unrelated: Clip = {
            id: 'clip-later',
            trackId: TRACK_ID,
            name: 'Later',
            startBeat: 8,
            endBeat: 12,
            type: 'audio',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '',
            locked: false,
            muted: false,
        };
        updateTrack(TRACK_ID, (track) => ({ ...track, clips: [...track.clips, unrelated] }));
        flushAutomergeStorageWrites();

        await redo();
        flushAutomergeStorageWrites();
        expect(clipIds()).toContain('clip-later');
        expect(clipIds()).toContain(provisional.id);
    });

    it('restores a recorded MIDI take with its notes, controller, and pitch-bend state after undo and redo', async () => {
        trackStore.set({
            tracks: [TrackDummy.create({ id: TRACK_ID, kind: 'midi', armed: true, clips: [] })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        takeLaneStore.set({ lanes: [] });
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        const notes = [{ id: 'note-1', pitch: 60, startBeat: 4, duration: 1, velocity: 100 }];
        const cc = [{ id: 'cc-1', controller: 1, value: 64, beat: 4, channel: 1 }];
        const pitchBend = [{ id: 'pb-1', value: 2048, beat: 4, channel: 1 }];
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: { [provisional.id]: notes },
            ccByClipId: { [provisional.id]: cc },
            pitchBendByClipId: { [provisional.id]: pitchBend },
        });
        flushAutomergeStorageWrites();

        await stopRecording(8);
        flushAutomergeStorageWrites();
        expect(midiStore.value?.notesByClipId[provisional.id]).toEqual(notes);

        // The removal inverse deletes the clip's MIDI data with the clip, so the
        // entry's redo has to carry it; a redo that restored clip and takes alone
        // handed back an empty MIDI take.
        await undo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.notesByClipId[provisional.id]).toBeUndefined();

        await redo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.notesByClipId[provisional.id]).toEqual(notes);
        expect(midiStore.value?.ccByClipId[provisional.id]).toEqual(cc);
        expect(midiStore.value?.pitchBendByClipId[provisional.id]).toEqual(pitchBend);
    });

    it('restores a recorded MIDI note with its expression curves after undo and redo', async () => {
        trackStore.set({
            tracks: [TrackDummy.create({ id: TRACK_ID, kind: 'midi', armed: true, clips: [] })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        takeLaneStore.set({ lanes: [] });
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        const notes = [
            {
                id: 'note-1',
                pitch: 60,
                startBeat: 4,
                duration: 2,
                velocity: 100,
                pressure: 10,
                pitchBendRangeSemitones: 48,
                expression: {
                    pressure: [
                        { offsetBeats: 1, value: 90 },
                        { offsetBeats: 1.8, value: 20 },
                    ],
                    slide: [{ offsetBeats: 1, value: 64 }],
                    pitchBend: [
                        { offsetBeats: 0.5, value: 4096 },
                        { offsetBeats: 1.5, value: 0 },
                    ],
                },
            },
        ];
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: { [provisional.id]: notes },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        flushAutomergeStorageWrites();

        await stopRecording(8);
        flushAutomergeStorageWrites();
        expect(midiStore.value?.notesByClipId[provisional.id]).toEqual(notes);

        await undo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.notesByClipId[provisional.id]).toBeUndefined();

        await redo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.notesByClipId[provisional.id]).toEqual(notes);
    });

    it('restores the recorded clip once when the redo target is already present', async () => {
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        flushAutomergeStorageWrites();
        await commitRecording({ ...provisional, audioBufferId: 'rec-buffer-1', startBeat: 4, endBeat: 6 });
        flushAutomergeStorageWrites();

        await undo();
        flushAutomergeStorageWrites();
        // A projection re-adds the clip under the same id before the redo.
        const reappeared = { ...provisional, audioBufferId: 'rec-buffer-1', startBeat: 4, endBeat: 6 } as Clip;
        updateTrack(TRACK_ID, (track) => ({ ...track, clips: [...track.clips, reappeared] }));
        flushAutomergeStorageWrites();

        await redo();
        flushAutomergeStorageWrites();
        expect(clipIds().filter((id) => id === provisional.id)).toHaveLength(1);
    });

    it('commits the placed passes in the one entry and replays them on redo', async () => {
        transportStore.set({ ...transportStore.value!, tempo: 120 });
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        stageRecordingTake({
            trackId: TRACK_ID,
            clipId: provisional.id,
            name: 'Take 2',
            startBeat: 4,
            endBeat: 8,
            sourceOffsetBeats: 0,
        });
        flushAutomergeStorageWrites();
        const recordedPlacements = (): (number | undefined)[][] =>
            (takeLaneStore.value?.lanes ?? []).flatMap((lane) =>
                lane.takes.map((take) => [take.passAnchorSeconds, take.passDepthSeconds])
            );

        // The capture began a quarter second (half a beat at 120 BPM) before the
        // record point, and the clip opens on that origin. The take opened with
        // the recording plays the clip's own media and is not placed; the pass
        // starts a quarter second into the clip's media and into the recording.
        await commitRecording(
            { ...provisional, audioBufferId: 'rec-buffer-1', startBeat: 3.5, endBeat: 6 },
            { provisionalStartBeat: 4, mediaOriginSeconds: 1.75, sourceContextOriginSeconds: 1.75 }
        );
        flushAutomergeStorageWrites();
        const placed = [
            [undefined, undefined],
            [0.25, 0.25],
        ];

        expect(undoHistoryStore.value?.past ?? []).toHaveLength(1);
        expect(recordedPlacements()).toEqual(placed);

        await undo();
        flushAutomergeStorageWrites();
        expect(recordedPlacements()).toEqual([]);

        await redo();
        flushAutomergeStorageWrites();
        expect(recordedPlacements()).toEqual(placed);
    });

    it('retires a staged audio pass witness after a capture-free Command commit', async () => {
        transportStore.set({ ...transportStore.value!, tempo: 120 });
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional audio clip');
        }
        stageRecordingTake({
            trackId: TRACK_ID,
            clipId: provisional.id,
            name: 'Pass 2',
            startBeat: 4,
            endBeat: 8,
            sourceOffsetBeats: 0,
        });
        const staged = takeLaneStore.value?.lanes.flatMap((lane) => lane.takes).find((take) => take.name === 'Pass 2');
        if (!staged) {
            throw new Error('expected a staged audio pass');
        }
        expect(recordingPassTiming.depthSeconds(staged, 0, 0)).toBeCloseTo(2, 10);

        flushAutomergeStorageWrites();
        await commitRecording({ ...provisional, audioBufferId: 'rec-buffer-1', endBeat: 8 });
        flushAutomergeStorageWrites();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(
            getCrdtDoc<{ tracks: NonNullable<typeof trackStore.value> }>('root')?.tracks.tracks[0]?.clips
        ).toMatchObject([{ id: provisional.id, audioBufferId: 'rec-buffer-1' }]);

        expect(() => recordingPassTiming.depthSeconds(staged, 0, 0)).toThrow(
            'Recording pass has no captured source timing'
        );
    });

    it('retires only the committed capture and preserves a concurrent recording witness', async () => {
        transportStore.set({ ...transportStore.value!, tempo: 120 });
        const [provisional] = startRecording(4);
        expect(provisional).toBeDefined();
        const concurrentId = 'concurrent-audio-capture';
        recordingPassTiming.begin(concurrentId, 6);
        const concurrent = createTake(concurrentId, 'Concurrent pass', 6, 10, 0);
        recordingPassTiming.stage(concurrent);
        const before = recordingPassTiming.depthSeconds(concurrent, 0, 0);
        flushAutomergeStorageWrites();
        await commitRecording({ ...provisional!, audioBufferId: 'rec-buffer-1', endBeat: 8 });
        expect(recordingPassTiming.depthSeconds(concurrent, 0, 0)).toBe(before);
        recordingPassTiming.retire(concurrentId);
    });

    it('retires a staged audio pass witness after a capture-supplied Command commit', async () => {
        transportStore.set({ ...transportStore.value!, tempo: 120 });
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional audio clip');
        }
        stageRecordingTake({
            trackId: TRACK_ID,
            clipId: provisional.id,
            name: 'Pass 2',
            startBeat: 4,
            endBeat: 8,
            sourceOffsetBeats: 0,
        });
        const staged = takeLaneStore.value?.lanes.flatMap((lane) => lane.takes).find((take) => take.name === 'Pass 2');
        if (!staged) {
            throw new Error('expected a staged audio pass');
        }
        expect(recordingPassTiming.depthSeconds(staged, 50, 2)).toBeCloseTo(0, 10);

        flushAutomergeStorageWrites();
        await commitRecording(
            { ...provisional, audioBufferId: 'rec-buffer-2', endBeat: 8 },
            { provisionalStartBeat: 4, mediaOriginSeconds: 2, sourceContextOriginSeconds: 50 }
        );
        flushAutomergeStorageWrites();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(() => recordingPassTiming.depthSeconds(staged, 50, 2)).toThrow(
            'Recording pass has no captured source timing'
        );
    });

    it('keeps capture-free MIDI Command commits witness-free', async () => {
        trackStore.set({
            tracks: [TrackDummy.create({ id: TRACK_ID, kind: 'midi', armed: true, clips: [] })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional MIDI clip');
        }
        stageRecordingTake({
            trackId: TRACK_ID,
            clipId: provisional.id,
            name: 'MIDI pass 2',
            startBeat: 4,
            endBeat: 8,
            sourceOffsetBeats: 0,
        });
        const staged = takeLaneStore.value?.lanes
            .flatMap((lane) => lane.takes)
            .find((take) => take.name === 'MIDI pass 2');
        if (!staged) {
            throw new Error('expected a staged MIDI pass');
        }
        expect(() => recordingPassTiming.depthSeconds(staged, 0, 0)).toThrow(
            'Recording pass has no captured source timing'
        );

        flushAutomergeStorageWrites();
        await commitRecording({ ...provisional, endBeat: 8 });
        flushAutomergeStorageWrites();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(() => recordingPassTiming.depthSeconds(staged, 0, 0)).toThrow(
            'Recording pass has no captured source timing'
        );
    });
    it('rejects lost authority before changing captured pass placement', async () => {
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('Expected provisional recording clip');
        }
        stageRecordingTake({
            trackId: TRACK_ID,
            clipId: provisional.id,
            name: 'Take 2',
            startBeat: 4,
            endBeat: 8,
            sourceOffsetBeats: 0,
        });
        flushAutomergeStorageWrites();
        const takesBefore = structuredClone(takeLaneStore.value);
        const rootBefore = JSON.stringify(getCrdtDoc('root'));

        await expect(
            commitRecording(
                { ...provisional, audioBufferId: 'rec-refused', startBeat: 3.5, endBeat: 6 },
                { provisionalStartBeat: 4, mediaOriginSeconds: 1.75 },
                { shouldExecute: () => false }
            )
        ).rejects.toThrow('Recording commit was refused by its execution guard');
        flushAutomergeStorageWrites();

        expect(takeLaneStore.value).toEqual(takesBefore);
        expect(JSON.stringify(getCrdtDoc('root'))).toBe(rootBefore);
        expect(undoHistoryStore.value?.past).toEqual([]);
    });

    // The live stop closes the take on the gesture beat; the audio capture
    // terminal commits a clip whose window is latency-compensated. The flat
    // take plays the clip's own media, so it takes the committed extent.
    it.each([
        { name: 'a compensated window', clipStart: 9.99, clipEnd: 12.0425, committedEnd: 12.0425 },
        { name: 'a capture inside the one-beat minimum', clipStart: 10, clipEnd: 10.25, committedEnd: 11 },
    ])('fits the flat take to the committed clip for $name, through undo and redo', async (scenario) => {
        const [provisional] = startRecording(10);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        flushAutomergeStorageWrites();
        await stopRecording(12.0625);
        flushAutomergeStorageWrites();
        expect(takeBoundsFor(provisional.id)).toEqual([[10, 12.0625]]);

        await commitRecording(
            { ...provisional, audioBufferId: 'rec-buffer-1', startBeat: scenario.clipStart, endBeat: scenario.clipEnd },
            { provisionalStartBeat: 10, mediaOriginSeconds: scenario.clipStart / 2 }
        );
        flushAutomergeStorageWrites();
        const committed = [[scenario.clipStart, scenario.committedEnd]];
        expect(findClip(provisional.id)).toMatchObject({
            startBeat: scenario.clipStart,
            endBeat: scenario.committedEnd,
        });
        expect(takeBoundsFor(provisional.id)).toEqual(committed);
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(1);

        await undo();
        flushAutomergeStorageWrites();
        expect(takeBoundsFor(provisional.id)).toEqual([]);

        await redo();
        flushAutomergeStorageWrites();
        expect(takeBoundsFor(provisional.id)).toEqual(committed);
    });
});
