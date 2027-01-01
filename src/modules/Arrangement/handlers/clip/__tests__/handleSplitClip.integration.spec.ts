import {
    change,
    clone,
    getChangesMetaSince,
    getHeads,
    getObjectId,
    hasHeads,
    load,
    merge,
    save,
    toJS,
    view,
} from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import * as automergeStorage from '#/infra/store/storage/createAutomergeStorage';
import {
    configureAutomergeStoragePort,
    AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY,
    runOutsideAutomergeStoragePublisherScope,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { projectOfflineAudioClipPlaybacks, resolveTrackClipsWithComping } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppActionBatch,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    captureProjectRootIdentity,
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    setupProjectionBridge,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { gainSeamPointId } from '../../../models/GainSeamPointId';
import { createTake, createTakeLane } from '../../../models/TakeLane';
import { type Track } from '../../../models/Track';
import { readClipSatelliteEntry, serializeClipSatelliteEntries } from '../../../stores/clipSatelliteState';
import { removeEnvelope, setAllEnvelopes, setEnvelope } from '../../../stores/gainEnvelopeStore';
import { takeLaneStore, type TakeLaneStoreState } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { setWarpState, warpStates } from '../../../stores/warpStates';
import * as splitClipUseCase from '../../../useCases/clipEditing/splitClip';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { handleSplitClip } from '../handleSplitClip';

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
});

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

let notifications: NotifyPayload[] = [];
let unsubscribeFromNotifications: () => void = () => undefined;

function expectWarningNotification(index: number, message: string): void {
    expect(notifications).toHaveLength(index + 1);
    expect(notifications[index]).toEqual({ message, level: 'warning' });
}

function makeAudioBuffer(channelData: Float32Array, sampleRate: number): AudioBuffer {
    return {
        getChannelData: () => channelData,
        length: channelData.length,
        numberOfChannels: 1,
        sampleRate,
        duration: channelData.length / sampleRate,
        copyFromChannel: () => undefined,
        copyToChannel: () => undefined,
    } as unknown as AudioBuffer;
}

type SplitWitnessRoot = {
    tracks: { tracks: Track[] };
    takeLanes: TakeLaneStoreState;
    transport: { tempo: number };
};

type SplitCommitBoundary = 'beforeCommit' | 'prospective';

async function splitAtCommitBoundary(boundary: SplitCommitBoundary, intervene: () => void, ignoreBeforeChange = false) {
    let guardReason: string | null | undefined;
    let rawOwnerReason: string | null | undefined;
    let checkRawOwners: (() => string | null) | undefined;
    if (boundary === 'prospective') {
        configureAutomergeStoragePort({
            getDoc: getCrdtDoc,
            getDocHeads: (id) => {
                const document = getCrdtDoc(id);
                return document && getHeads(document);
            },
            getSemanticMessage: () => undefined,
            hasDoc: (id) => getCrdtDoc(id) !== undefined,
            mutateDoc: ({ docId, changedKeys, changeFn, message, snapshotTransaction, beforeChange }) => {
                if (docId === 'root') {
                    intervene();
                    if (!checkRawOwners) {
                        throw new Error('Expected the retained source guard before publication');
                    }
                    rawOwnerReason = checkRawOwners();
                }
                mutateCrdtDoc({
                    id: docId,
                    changeFn,
                    message,
                    snapshotTransaction,
                    localSlots: changedKeys,
                    beforeChange: ignoreBeforeChange ? undefined : beforeChange,
                });
            },
        });
    }
    const execute = handleSplitClip.execute;
    const spy = vi.spyOn(handleSplitClip, 'execute').mockImplementation(async (action, context) => {
        const result = await execute(action, context);
        if (!result || typeof result !== 'object' || !('commitValidation' in result) || !result.commitValidation) {
            throw new Error('Expected the real forward split source guard');
        }
        const validation = result.commitValidation;
        checkRawOwners = validation.beforeCommit;
        return {
            ...result,
            commitValidation: {
                ...validation,
                beforeCommit: () => {
                    if (boundary === 'beforeCommit') {
                        intervene();
                    }
                    guardReason = validation.beforeCommit();
                    if (boundary === 'beforeCommit') {
                        rawOwnerReason = guardReason;
                    }
                    return guardReason;
                },
                validateDocument: (document) => {
                    guardReason = validation.validateDocument(document);
                    return guardReason;
                },
            },
        };
    });
    try {
        const result = await executeAppActionBatch(
            [
                {
                    type: 'splitClip',
                    payload: { clipId: 'clip-1', beat: 4, resolvedBeat: 4, rightClipId: 'guarded-right' },
                },
            ],
            { source: 'manual', requireCompensation: true }
        );
        return { result, guardReason, rawOwnerReason };
    } finally {
        spy.mockRestore();
        registerCrdtStorageRuntime();
    }
}

describe('handleSplitClip atomic integration', () => {
    beforeEach(() => {
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('split clip atomic integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getTransportHandlers());
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        const clip = ClipDummy.create({
            id: 'clip-1',
            name: 'Intro',
            trackId: 'track-1',
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
        });
        const track = TrackDummy.create({ id: 'track-1', name: 'Keys', kind: 'midi', clips: [clip] });
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: {
                'clip-1': [
                    { id: 'note-left', pitch: 60, startBeat: 1, duration: 1, velocity: 80 },
                    { id: 'note-span', pitch: 64, startBeat: 3, duration: 3, velocity: 90 },
                    { id: 'note-right', pitch: 67, startBeat: 6, duration: 1, velocity: 100 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        transportStore.set({ ...defaultTransportState, tempo: 120 });
        tempoMapStore.set({ changes: [] });
        takeLaneStore.set({ lanes: [] });
        warpStates.clear();
        setAllEnvelopes({});
        automationStore.set({ lanes: [] });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        unsubscribeFromNotifications();
        Container.clear();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        takeLaneStore.set({ lanes: [] });
        warpStates.clear();
        setAllEnvelopes({});
        automationStore.set({ lanes: [] });
        vi.restoreAllMocks();
        transportStore.set({ ...defaultTransportState });
        tempoMapStore.set({ changes: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('commits and losslessly round-trips clip geometry and MIDI identities through undo and redo', async () => {
        const beforeNotes = structuredClone(midiStore.value!.notesByClipId['clip-1']);
        const result = await executeAppActionBatch([{ type: 'splitClip', payload: { clipId: 'clip-1', beat: 4 } }], {
            source: 'prompt',
            requireCompensation: true,
        });

        expect(result).toMatchObject({ status: 'committed' });
        const splitClips = trackStore.value!.tracks[0]!.clips;
        const rightClip = splitClips.find((clip) => clip.id !== 'clip-1')!;
        const splitNotes = structuredClone(midiStore.value!.notesByClipId);
        expect(splitClips).toMatchObject([
            { id: 'clip-1', name: 'Intro (L)', startBeat: 0, endBeat: 4 },
            { id: rightClip.id, name: 'Intro (R)', startBeat: 4, endBeat: 8 },
        ]);
        expect(splitNotes['clip-1']).toMatchObject([
            { id: 'note-left', startBeat: 1, duration: 1 },
            { id: 'note-span', startBeat: 3, duration: 1 },
        ]);
        expect(splitNotes[rightClip.id]).toMatchObject([
            { startBeat: 0, duration: 2 },
            { id: 'note-right', startBeat: 2, duration: 1 },
        ]);

        await undo();
        expect(trackStore.value!.tracks[0]!.clips).toMatchObject([
            { id: 'clip-1', name: 'Intro', startBeat: 0, endBeat: 8 },
        ]);
        expect(midiStore.value!.notesByClipId['clip-1']).toEqual(beforeNotes);
        expect(midiStore.value!.notesByClipId).not.toHaveProperty(rightClip.id);

        await redo();
        expect(trackStore.value!.tracks[0]!.clips).toMatchObject([
            { id: 'clip-1', name: 'Intro (L)', startBeat: 0, endBeat: 4 },
            { id: rightClip.id, name: 'Intro (R)', startBeat: 4, endBeat: 8 },
        ]);
        expect(midiStore.value!.notesByClipId).toEqual(splitNotes);
    });

    it('keeps the split and undo entry when right-side MIDI changed externally', async () => {
        const originalClips = structuredClone(trackStore.value!.tracks[0]!.clips);
        const originalNotesByClipId = structuredClone(midiStore.value!.notesByClipId);

        await executeAppActionBatch([{ type: 'splitClip', payload: { clipId: 'clip-1', beat: 4 } }], {
            source: 'prompt',
            requireCompensation: true,
        });
        const rightClip = trackStore.value!.tracks[0]!.clips.find((clip) => clip.id !== 'clip-1')!;
        const rightNotes = midiStore.value!.notesByClipId[rightClip.id]!;
        const preparedRightNoteVelocity = rightNotes[0]!.velocity;
        midiStore.set({
            ...midiStore.value!,
            notesByClipId: {
                ...midiStore.value!.notesByClipId,
                [rightClip.id]: [{ ...rightNotes[0]!, velocity: 12 }, ...rightNotes.slice(1)],
            },
        });
        flushAutomergeStorageWrites();

        const staleUndoNotification = notifications.length;
        await undo();
        expectWarningNotification(
            staleUndoNotification,
            'Cannot undo "Split clip "Intro" at 2.1.1": project state has changed'
        );

        expect(undoStore.value!.past).toHaveLength(1);
        expect(undoStore.value!.future).toHaveLength(0);
        expect(trackStore.value!.tracks[0]!.clips).toHaveLength(2);
        expect(midiStore.value!.notesByClipId[rightClip.id]![0]!.velocity).toBe(12);

        midiStore.set({
            ...midiStore.value!,
            notesByClipId: {
                ...midiStore.value!.notesByClipId,
                [rightClip.id]: [{ ...rightNotes[0]!, velocity: preparedRightNoteVelocity }, ...rightNotes.slice(1)],
            },
        });
        flushAutomergeStorageWrites();

        await undo();

        expect(trackStore.value!.tracks[0]!.clips).toEqual(originalClips);
        expect(midiStore.value!.notesByClipId).toEqual(originalNotesByClipId);
        expect(undoStore.value!.past).toHaveLength(0);
        expect(undoStore.value!.future).toHaveLength(1);
    });

    it.each(['tempo-first', 'split-first'] as const)(
        'round-trips an audio split prepared before a tempo write (%s)',
        async (order) => {
            const clip = ClipDummy.create({
                id: 'clip-1',
                name: 'Audio Intro',
                trackId: 'track-1',
                type: 'audio',
                startBeat: 0,
                endBeat: 8,
                audioBufferId: 'audio-buffer-1',
            });
            const track = TrackDummy.create({ id: 'track-1', name: 'Audio', kind: 'audio', clips: [clip] });
            trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
            flushAutomergeStorageWrites();
            const channelData = new Float32Array(700).fill(1);
            channelData.fill(-1, 251);
            vi.spyOn(audioBufferCache, 'get').mockReturnValue(makeAudioBuffer(channelData, 100));
            const actions =
                order === 'tempo-first'
                    ? ([
                          { type: 'setTempo', payload: { bpm: 60 } },
                          { type: 'splitClip', payload: { clipId: 'clip-1', beat: 4 } },
                      ] as const)
                    : ([
                          { type: 'splitClip', payload: { clipId: 'clip-1', beat: 4 } },
                          { type: 'setTempo', payload: { bpm: 60 } },
                      ] as const);

            const result = await executeAppActionBatch(actions, {
                source: 'prompt',
                requireCompensation: true,
            });

            expect(result).toMatchObject({ status: 'committed' });
            expect(trackStore.value!.tracks[0]!.clips).toMatchObject([
                { id: 'clip-1', endBeat: 5 },
                { startBeat: 5, endBeat: 8 },
            ]);
            expect(transportStore.value?.tempo).toBe(60);

            await undo();
            await undo();
            expect(trackStore.value!.tracks[0]!.clips).toMatchObject([{ id: 'clip-1', startBeat: 0, endBeat: 8 }]);
            expect(transportStore.value?.tempo).toBe(120);

            await redo();
            await redo();
            expect(trackStore.value!.tracks[0]!.clips).toMatchObject([
                { id: 'clip-1', endBeat: 5 },
                { startBeat: 5, endBeat: 8 },
            ]);
            expect(transportStore.value?.tempo).toBe(60);
        }
    );

    it('accepts a raw signed-zero take through its canonical projected split prefix', async () => {
        const clip = ClipDummy.create({
            id: 'clip-1',
            trackId: 'track-1',
            type: 'audio',
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'signed-zero-buffer',
        });
        trackStore.set({
            tracks: [TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [clip] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        const take = { ...createTake(clip.id, 'Signed zero pass', 0, 8, -0), id: 'signed-zero-take' };
        const lane = {
            ...createTakeLane('track-1'),
            id: 'signed-zero-lane',
            takes: [take],
            activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: take.id }],
        };
        takeLaneStore.set({ lanes: [lane] });
        flushAutomergeStorageWrites();
        // Ordinary store writes use JSON-safe values. Seed a raw Automerge value
        // directly, then use the normal hydration boundary.
        mutateCrdtDoc<{ takeLanes: TakeLaneStoreState }>({
            id: 'root',
            changeFn: (doc) => {
                doc.takeLanes = { lanes: [lane] };
            },
        });
        takeLaneStore.hydrate();
        const raw = getCrdtDoc<{ takeLanes: TakeLaneStoreState }>('root');
        expect(Object.is(raw?.takeLanes.lanes[0]?.takes[0]?.sourceOffsetBeats, -0)).toBe(true);
        expect(Object.is(takeLaneStore.value?.lanes[0]?.takes[0]?.sourceOffsetBeats, 0)).toBe(true);
        const sampleRate = 48000;
        const scale = 2 ** 20;
        const pcm = Float32Array.from({ length: 4 * sampleRate }, (_, frame) => frame / scale);
        vi.spyOn(audioBufferCache, 'get').mockReturnValue(makeAudioBuffer(pcm, sampleRate));
        const sourceFrameAtCut = (clips: Track['clips']): number => {
            const programme = resolveTrackClipsWithComping('track-1', clips);
            const selected = programme.find((part) => part.startBeat <= 4 && part.endBeat > 4);
            if (!selected) {
                throw new Error('Expected source at the cut');
            }
            const [playback] = projectOfflineAudioClipPlaybacks({
                clip: selected,
                bufferDurationSeconds: pcm.length / sampleRate,
                regionStartBeat: 4,
                regionStartSec: 2,
                durationSeconds: 2,
                compensationDelay: 0,
                projectBeatToSeconds: (beat) => beat / 2,
                resolveTempoAtBeat: () => 120,
            });
            if (!playback) {
                throw new Error('Expected the physical source read');
            }
            expect(playback.bufferOffsetSec).toBe(2);
            const frame = Math.round(playback.bufferOffsetSec * sampleRate);
            expect(frame).toBe(96000);
            expect(pcm[frame]).toBe(96000 / scale);
            return frame;
        };
        const originalFrame = sourceFrameAtCut([clip]);
        const result = await executeAppActionBatch(
            [
                {
                    type: 'splitClip',
                    payload: { clipId: clip.id, beat: 4, resolvedBeat: 4, rightClipId: 'signed-zero-right' },
                },
            ],
            { source: 'manual', requireCompensation: true }
        );
        expect(result.status).toBe('committed');
        expect(undoStore.value?.past).toHaveLength(1);
        expect(getCrdtDoc('root')?.[AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY]).toBeDefined();
        expect(sourceFrameAtCut(trackStore.value!.tracks[0]!.clips)).toBe(originalFrame);
        expect(takeLaneStore.value?.lanes[0]?.takes.map((item) => item.clipId)).toEqual([clip.id, 'signed-zero-right']);
        expect(takeLaneStore.value?.lanes[0]?.takes.every((item) => item.sourceOffsetBeats === 0)).toBe(true);
    });

    it('refuses an admitted source projection that differs from the authoritative raw prefix', async () => {
        const clip = ClipDummy.create({ id: 'clip-1', trackId: 'track-1', startBeat: 0, endBeat: 8 });
        trackStore.set({
            tracks: [TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [clip] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        // Deliberately leave the projected store stale. A promotion from that
        // beat-only view must not overwrite the independently retained source.
        mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
            id: 'root',
            changeFn: (document) => {
                document.tracks.tracks[0]!.clips[0]!.audioOffsetSeconds = 1;
            },
        });
        const before = structuredClone(getCrdtDoc('root'));
        expect(trackStore.value?.tracks[0]?.clips[0]?.audioOffsetSeconds).toBeUndefined();
        const result = await executeAppActionBatch(
            [
                {
                    type: 'splitClip',
                    payload: {
                        clipId: clip.id,
                        beat: 4,
                        resolvedBeat: 4,
                        rightClipId: 'stale-source-right',
                    },
                },
            ],
            { source: 'manual', requireCompensation: true }
        );
        expect(result.status).not.toBe('committed');
        expect(getCrdtDoc('root')).toEqual(before);
        expect(getCrdtDoc('root')?.[AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY]).toBeUndefined();
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it('refuses an admitted take-lane projection that differs from the authoritative raw prefix', async () => {
        const clip = ClipDummy.create({ id: 'clip-1', trackId: 'track-1', startBeat: 0, endBeat: 8 });
        trackStore.set({
            tracks: [TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [clip] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        takeLaneStore.set({ lanes: [] });
        flushAutomergeStorageWrites();
        const rawTake = createTake('clip-1', 'Raw take', 0, 8);
        mutateCrdtDoc<{ takeLanes: TakeLaneStoreState }>({
            id: 'root',
            changeFn: (document) => {
                document.takeLanes = {
                    lanes: [
                        {
                            ...createTakeLane('track-1'),
                            takes: [rawTake],
                            activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: rawTake.id }],
                        },
                    ],
                };
            },
        });
        const before = structuredClone(getCrdtDoc('root'));
        expect(takeLaneStore.value?.lanes).toEqual([]);
        const split = vi.spyOn(splitClipUseCase, 'splitClip');
        const result = await executeAppActionBatch(
            [
                {
                    type: 'splitClip',
                    payload: {
                        clipId: clip.id,
                        beat: 4,
                        resolvedBeat: 4,
                        rightClipId: 'stale-take-lanes-right',
                    },
                },
            ],
            { source: 'manual', requireCompensation: true }
        );
        expect(split).not.toHaveBeenCalled();
        expect(result.status).toBe('conflicted');
        expect(getCrdtDoc('root')).toEqual(before);
        expect(getCrdtDoc('root')?.[AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY]).toBeUndefined();
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it('does not publish a source member when a forward split reports success without its domain effect', async () => {
        const clip = ClipDummy.create({ id: 'clip-1', trackId: 'track-1', startBeat: 0, endBeat: 8 });
        trackStore.set({
            tracks: [TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [clip] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        const before = structuredClone(getCrdtDoc('root'));
        const split = vi.spyOn(splitClipUseCase, 'splitClip').mockReturnValue('missing-right');
        const result = await executeAppActionBatch(
            [
                {
                    type: 'splitClip',
                    payload: {
                        clipId: clip.id,
                        beat: 4,
                        resolvedBeat: 4,
                        rightClipId: 'missing-right',
                    },
                },
            ],
            { source: 'manual', requireCompensation: true }
        );
        expect(split).toHaveBeenCalledOnce();
        expect(result.status).not.toBe('committed');
        expect(getCrdtDoc('root')).toEqual(before);
        expect(getCrdtDoc('root')?.[AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY]).toBeUndefined();
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it.each(['beforeCommit', 'prospective'] as const)(
        'does not certify a source or clock intervention at %s',
        async (boundary) => {
            const clip = ClipDummy.create({ id: 'clip-1', trackId: 'track-1', startBeat: 0, endBeat: 8 });
            trackStore.set({
                tracks: [TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [clip] })],
                selectedTrackId: null,
                ghostClips: [],
            });
            flushAutomergeStorageWrites();
            const stop = setupProjectionBridge();
            let peer: unknown;
            let intervened = false;
            const intervene = () => {
                if (intervened) {
                    return;
                }
                intervened = true;
                runOutsideAutomergeStoragePublisherScope(() =>
                    mutateCrdtDoc<{
                        tracks: { tracks: Track[] };
                        transport: { tempo: number };
                    }>({
                        id: 'root',
                        changeFn: (document) => {
                            document.tracks.tracks[0]!.clips[0]!.audioBufferId = 'peer-source';
                            document.transport.tempo = 90;
                        },
                    })
                );
                peer = structuredClone(getCrdtDoc('root'));
            };
            if (boundary === 'prospective') {
                configureAutomergeStoragePort({
                    getDoc: getCrdtDoc,
                    getDocHeads: (id) => {
                        const document = getCrdtDoc(id);
                        return document && getHeads(document);
                    },
                    getSemanticMessage: () => undefined,
                    hasDoc: (id) => getCrdtDoc(id) !== undefined,
                    mutateDoc: ({ docId, changedKeys, changeFn, message, snapshotTransaction, beforeChange }) => {
                        if (docId === 'root') {
                            intervene();
                        }
                        mutateCrdtDoc({
                            id: docId,
                            changeFn,
                            message,
                            snapshotTransaction,
                            localSlots: changedKeys,
                            beforeChange,
                        });
                    },
                });
            }
            const execute = handleSplitClip.execute;
            const spy = vi.spyOn(handleSplitClip, 'execute').mockImplementation(async (action, context) => {
                const result = await execute(action, context);
                if (
                    !result ||
                    typeof result !== 'object' ||
                    !('commitValidation' in result) ||
                    !result.commitValidation
                ) {
                    throw new Error('Expected actual forward source guard');
                }
                const validation = result.commitValidation;
                return {
                    ...result,
                    commitValidation: {
                        ...validation,
                        beforeCommit: () => {
                            if (boundary === 'beforeCommit') {
                                intervene();
                            }
                            return validation.beforeCommit();
                        },
                        validateDocument: validation.validateDocument,
                    },
                };
            });
            try {
                const result = await executeAppActionBatch(
                    [
                        {
                            type: 'splitClip',
                            payload: {
                                clipId: clip.id,
                                beat: 4,
                                resolvedBeat: 4,
                                rightClipId: 'guarded-right',
                            },
                        },
                    ],
                    { source: 'manual', requireCompensation: true }
                );
                expect(intervened).toBe(true);
                expect(result.status).not.toBe('committed');
                expect(getCrdtDoc('root')).toEqual(peer);
                expect(getCrdtDoc('root')?.[AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY]).toBeUndefined();
                expect(trackStore.value?.tracks[0]?.clips).toHaveLength(1);
                expect(undoStore.value?.past).toHaveLength(0);
            } finally {
                spy.mockRestore();
                registerCrdtStorageRuntime();
                stop();
            }
        }
    );

    it.each(
        [
            'color',
            'track-name',
            'canonical',
            'clip-incarnation',
            'lane-incarnation',
            'take-incarnation',
            'region-incarnation',
            'gap-incarnation',
            'root-incarnation',
            'source-ABA',
            'clock-ABA',
            'duplicate-clip',
            'reserved-alternative',
            'foreign-take-owner',
            'source-lock',
            'track-kind',
            'active-alternative',
        ].flatMap((peer) => (['beforeCommit', 'prospective'] as const).map((boundary) => ({ peer, boundary })))
    )('authenticates scoped $peer at the real $boundary boundary', async ({ peer, boundary }) => {
        const clip = ClipDummy.create({
            id: 'clip-1',
            trackId: 'track-1',
            startBeat: 0,
            endBeat: 8,
            audioOffsetBeats: 0,
            audioOffsetSeconds: 0,
            audioUnwrappedOffsetSeconds: 0,
        });
        trackStore.set({
            tracks: [TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [clip] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        const audioSource = {
            startBeat: 0,
            audioOffsetSeconds: 0,
            audioLoopStartSeconds: 0,
            audioLoopPassEntrySeconds: 0,
            audioLoopPassOriginBeat: 0,
            loopOriginBeat: 0,
            loopLength: 8,
        };
        const take = { ...createTake(clip.id, 'Captured take', 0, 8, 0), id: 'captured-take', sourceOffsetSeconds: 0 };
        takeLaneStore.set({
            lanes: [
                {
                    ...createTakeLane('track-1'),
                    id: 'captured-lane',
                    takes: [take],
                    activeCompRegions: [{ startBeat: 1, endBeat: 7, takeId: take.id, audioSource }],
                    baseGapAudioSources: [
                        { clipId: clip.id, startBeat: 0, endBeat: 1, audioSource },
                        { clipId: clip.id, startBeat: 7, endBeat: 8, audioSource },
                    ],
                },
            ],
        });
        flushAutomergeStorageWrites();
        const before = getCrdtDoc<SplitWitnessRoot>('root');
        if (!before) {
            throw new Error('Expected actual raw source owners');
        }
        const original = toJS(before);
        const originalLane = original.takeLanes.lanes[0]!;
        const originalGap = originalLane.baseGapAudioSources?.[0];
        if (!originalGap) {
            throw new Error('Expected an actual raw base-gap owner');
        }
        const rootIdentity = captureProjectRootIdentity();
        const rawOwner = (document: SplitWitnessRoot) => {
            const lane = document.takeLanes.lanes[0]!;
            switch (peer) {
                case 'clip-incarnation':
                    return document.tracks.tracks[0]!.clips[0];
                case 'lane-incarnation':
                    return lane;
                case 'take-incarnation':
                    return lane.takes[0];
                case 'region-incarnation':
                    return lane.activeCompRegions[0];
                case 'gap-incarnation':
                    return lane.baseGapAudioSources?.[0];
                default:
                    return undefined;
            }
        };
        const originalOwner = rawOwner(before);
        const originalObjectId = originalOwner && getObjectId(originalOwner);
        const peerClip = ClipDummy.create({
            id: 'peer',
            trackId: 'track-1',
            startBeat: 12,
            endBeat: 16,
            audioOffsetSeconds: 0,
            audioUnwrappedOffsetSeconds: 0,
        });
        const stop = setupProjectionBridge();
        let intervened = false;
        let peerDocument: unknown;
        const intervene = () => {
            if (intervened) {
                return;
            }
            intervened = true;
            runOutsideAutomergeStoragePublisherScope(() => {
                if (peer === 'root-incarnation') {
                    const temporary = change(clone(before), (document) => {
                        document.tracks.tracks[0]!.name = 'Temporary installed project';
                    });
                    replaceCrdtDoc({ id: 'root', doc: temporary });
                    replaceCrdtDoc({ id: 'root', doc: load<SplitWitnessRoot>(save(before)) });
                } else {
                    mutateCrdtDoc<SplitWitnessRoot>({
                        id: 'root',
                        changeFn: (document) => {
                            const track = document.tracks.tracks[0]!;
                            const lane = document.takeLanes.lanes[0]!;
                            switch (peer) {
                                case 'color':
                                    track.clips[0]!.color = 'peer-blue';
                                    break;
                                case 'track-name':
                                    track.name = 'Peer name';
                                    break;
                                case 'canonical':
                                    track.clips.push(peerClip);
                                    break;
                                case 'clip-incarnation':
                                    track.clips[0] = structuredClone(original.tracks.tracks[0]!.clips[0]!);
                                    break;
                                case 'lane-incarnation':
                                    document.takeLanes.lanes[0] = structuredClone(originalLane);
                                    break;
                                case 'take-incarnation':
                                    lane.takes[0] = structuredClone(originalLane.takes[0]!);
                                    break;
                                case 'region-incarnation':
                                    lane.activeCompRegions[0] = structuredClone(originalLane.activeCompRegions[0]!);
                                    break;
                                case 'gap-incarnation':
                                    lane.baseGapAudioSources![0] = structuredClone(originalGap);
                                    break;
                                case 'source-ABA':
                                    track.clips[0]!.audioBufferId = 'intervening-source';
                                    break;
                                case 'clock-ABA':
                                    document.transport.tempo = 90;
                                    break;
                                case 'duplicate-clip':
                                    track.clips.push(structuredClone(original.tracks.tracks[0]!.clips[0]!));
                                    break;
                                case 'reserved-alternative':
                                    track.alternatives[0]!.clips.push({ ...peerClip, id: 'guarded-right' });
                                    break;
                                case 'foreign-take-owner':
                                    document.takeLanes.lanes.push({
                                        ...createTakeLane('track-1'),
                                        id: 'peer-lane',
                                        takes: [structuredClone(originalLane.takes[0]!)],
                                    });
                                    break;
                                case 'source-lock':
                                    track.clips[0]!.locked = true;
                                    break;
                                case 'track-kind':
                                    track.kind = 'folder';
                                    break;
                                case 'active-alternative':
                                    track.activeAlternativeId = 'peer-alternative';
                                    break;
                            }
                        },
                    });
                    if (peer === 'source-ABA' || peer === 'clock-ABA') {
                        mutateCrdtDoc<SplitWitnessRoot>({
                            id: 'root',
                            changeFn: (document) => {
                                if (peer === 'source-ABA') {
                                    document.tracks.tracks[0]!.clips[0]!.audioBufferId =
                                        original.tracks.tracks[0]!.clips[0]!.audioBufferId;
                                } else {
                                    document.transport.tempo = original.transport.tempo;
                                }
                            },
                        });
                    }
                }
            });
            const current = getCrdtDoc<SplitWitnessRoot>('root');
            if (!current) {
                throw new Error('Expected the retained peer project');
            }
            peerDocument = toJS(current);
            if (originalObjectId) {
                const currentOwner = rawOwner(current);
                expect(currentOwner).toBeDefined();
                expect(getObjectId(currentOwner!)).not.toBe(originalObjectId);
                expect(peerDocument).toEqual(original);
            }
            if (peer === 'source-ABA' || peer === 'clock-ABA' || peer === 'root-incarnation') {
                expect(peerDocument).toEqual(original);
            }
            if (peer === 'root-incarnation') {
                expect(captureProjectRootIdentity()).not.toBe(rootIdentity);
            }
        };
        try {
            const { result, guardReason, rawOwnerReason } = await splitAtCommitBoundary(boundary, intervene);
            expect(intervened).toBe(true);
            const positive = peer === 'color' || peer === 'track-name' || peer === 'canonical';
            if (positive) {
                expect(rawOwnerReason).toBeNull();
                expect(guardReason).toBeNull();
                expect(result.status).toBe('committed');
                const raw = getCrdtDoc<SplitWitnessRoot>('root');
                const track = raw?.tracks.tracks[0];
                expect(raw && toJS(raw).tracks).toEqual(raw?.tracks);
                expect(track?.clips.find((row) => row.id === 'clip-1')).toMatchObject({
                    endBeat: 4,
                    audioOffsetSeconds: 0,
                });
                expect(track?.clips.find((row) => row.id === 'guarded-right')).toMatchObject({
                    startBeat: 4,
                    endBeat: 8,
                    audioOffsetSeconds: 2,
                });
                if (peer === 'color') {
                    expect(track?.clips.find((row) => row.id === 'clip-1')?.color).toBe('peer-blue');
                } else if (peer === 'track-name') {
                    expect(track?.name).toBe('Peer name');
                } else {
                    expect(track?.clips.find((row) => row.id === 'peer')).toEqual(peerClip);
                }
                expect(getCrdtDoc('root')?.[AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY]).toBeDefined();
                expect(undoStore.value?.past).toHaveLength(1);
                expect(trackStore.value?.tracks).toEqual(raw?.tracks.tracks);
            } else {
                expect(rawOwnerReason).toBe('Split source owners or clock changed before commit');
                expect(result.status).not.toBe('committed');
                expect(toJS(getCrdtDoc('root')!)).toEqual(peerDocument);
                expect(getCrdtDoc('root')?.[AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY]).toBeUndefined();
                expect(undoStore.value?.past).toHaveLength(0);
            }
        } finally {
            stop();
        }
    });

    it.each([
        ['none', 'affected'],
        ['captured', 'affected'],
        ['empty', 'affected-existing'],
        ['none', 'other'],
        ['captured', 'other'],
    ] as const)(
        'authenticates late %s lane ownership on %s track before prospective source publication',
        async (initial, target) => {
            const clip = ClipDummy.create({
                id: 'clip-1',
                trackId: 'track-1',
                startBeat: 0,
                endBeat: 8,
                audioOffsetSeconds: 0,
                audioUnwrappedOffsetSeconds: 0,
            });
            const other = ClipDummy.create({
                id: 'other-clip',
                trackId: 'track-2',
                startBeat: 12,
                endBeat: 20,
                audioOffsetSeconds: 0,
                audioUnwrappedOffsetSeconds: 0,
            });
            trackStore.set({
                tracks: [
                    TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [clip] }),
                    TrackDummy.create({ id: 'track-2', kind: 'audio', clips: [other] }),
                ],
                selectedTrackId: null,
                ghostClips: [],
            });
            const initialLane = {
                ...createTakeLane('track-1'),
                id: 'initial-lane',
                takes:
                    initial === 'captured'
                        ? [{ ...createTake(clip.id, 'Initial take', 0, 8, 0), id: 'initial-take' }]
                        : [],
            };
            takeLaneStore.set({ lanes: initial === 'none' ? [] : [initialLane] });
            flushAutomergeStorageWrites();
            const affected = target !== 'other';
            const take = {
                ...createTake(affected ? clip.id : other.id, 'Late take', affected ? 0 : 12, affected ? 8 : 20, 0),
                id: 'fresh-peer-take',
            };
            const lane = { ...createTakeLane(affected ? 'track-1' : 'track-2'), id: 'fresh-peer-lane', takes: [take] };
            const stop = setupProjectionBridge();
            let peer: unknown;
            let intervened = false;
            const intervene = () => {
                if (intervened) {
                    return;
                }
                intervened = true;
                runOutsideAutomergeStoragePublisherScope(() =>
                    mutateCrdtDoc<SplitWitnessRoot>({
                        id: 'root',
                        changeFn: (document) => {
                            if (target === 'affected-existing') {
                                document.takeLanes.lanes[0]!.takes.push(take);
                            } else {
                                document.takeLanes.lanes.push(lane);
                            }
                        },
                    })
                );
                const raw = getCrdtDoc('root');
                if (!raw) {
                    throw new Error('Expected actual late peer');
                }
                peer = toJS(raw);
            };
            try {
                const { result, rawOwnerReason } = await splitAtCommitBoundary('prospective', intervene);
                expect(intervened).toBe(true);
                const raw = getCrdtDoc<SplitWitnessRoot>('root');
                if (!raw) {
                    throw new Error('Expected retained root');
                }
                if (affected) {
                    expect(result.status).not.toBe('committed');
                    expect(rawOwnerReason).toBe('Split source owners or clock changed before commit');
                    expect(toJS(raw)).toEqual(peer);
                    expect(raw.tracks).toEqual(toJS(raw).tracks);
                    expect(undoStore.value?.past).toHaveLength(0);
                    expect(getCrdtDoc('root')?.[AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY]).toBeUndefined();
                } else {
                    expect(result.status).toBe('committed');
                    expect(rawOwnerReason).toBeNull();
                    expect(raw.tracks.tracks[0]?.clips).toMatchObject([
                        { id: clip.id, endBeat: 4 },
                        { id: 'guarded-right', startBeat: 4 },
                    ]);
                    expect(raw.takeLanes.lanes.find((row) => row.id === lane.id)).toEqual(lane);
                    expect(trackStore.value?.tracks).toEqual(raw.tracks.tracks);
                    expect(undoStore.value?.past).toHaveLength(1);
                }
            } finally {
                stop();
            }
        }
    );

    it('refuses a stale early source certificate when a late-peer port omits the opt-in pre-change hook', async () => {
        const clip = ClipDummy.create({
            id: 'clip-1',
            trackId: 'track-1',
            startBeat: 0,
            endBeat: 8,
            audioOffsetSeconds: 0,
            audioUnwrappedOffsetSeconds: 0,
        });
        trackStore.set({
            tracks: [TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [clip] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        let peer: unknown;
        let intervened = false;
        const intervene = () => {
            if (intervened) {
                return;
            }
            intervened = true;
            runOutsideAutomergeStoragePublisherScope(() => {
                mutateCrdtDoc<SplitWitnessRoot>({
                    id: 'root',
                    changeFn: (document) => {
                        document.tracks.tracks[0]!.clips[0]!.audioBufferId = 'intervening-source';
                    },
                });
                mutateCrdtDoc<SplitWitnessRoot>({
                    id: 'root',
                    changeFn: (document) => {
                        document.tracks.tracks[0]!.clips[0]!.audioBufferId = clip.audioBufferId;
                    },
                });
            });
            const document = getCrdtDoc('root');
            if (!document) {
                throw new Error('Expected actual peer root');
            }
            peer = toJS(document);
        };
        const { result, rawOwnerReason } = await splitAtCommitBoundary('prospective', intervene, true);
        expect(intervened).toBe(true);
        expect(rawOwnerReason).toBe('Split source owners or clock changed before commit');
        expect(result.status).not.toBe('committed');
        const document = getCrdtDoc('root');
        if (!document) {
            throw new Error('Expected retained peer root');
        }
        expect(toJS(document)).toEqual(peer);
        expect(document.tracks).toEqual(toJS(document).tracks);
        expect(document[AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY]).toBeUndefined();
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it('checks an unreachable backend future on a historical view, then publishes a writable same-frontier split', async () => {
        const clip = ClipDummy.create({
            id: 'clip-1',
            trackId: 'track-1',
            startBeat: 0,
            endBeat: 8,
            audioOffsetSeconds: 0,
            audioUnwrappedOffsetSeconds: 0,
        });
        trackStore.set({
            tracks: [TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [clip] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        const stop = setupProjectionBridge();
        let checkRawOwners: (() => string | null) | undefined;
        let futureObserved = false;
        let intervened = false;
        const execute = handleSplitClip.execute;
        const spy = vi.spyOn(handleSplitClip, 'execute').mockImplementation(async (action, context) => {
            const result = await execute(action, context);
            if (!result || typeof result !== 'object' || !('commitValidation' in result) || !result.commitValidation) {
                throw new Error('Expected the actual forward source guard');
            }
            checkRawOwners = result.commitValidation.beforeCommit;
            return result;
        });
        configureAutomergeStoragePort({
            getDoc: getCrdtDoc,
            getDocHeads: (id) => {
                const document = getCrdtDoc(id);
                return document && getHeads(document);
            },
            getSemanticMessage: () => undefined,
            hasDoc: (id) => getCrdtDoc(id) !== undefined,
            mutateDoc: ({ docId, changedKeys, changeFn, message, snapshotTransaction, beforeChange }) => {
                if (docId === 'root' && !intervened) {
                    intervened = true;
                    const current = getCrdtDoc<SplitWitnessRoot>('root');
                    if (!current || !checkRawOwners) {
                        throw new Error('Expected actual source frontier and guard');
                    }
                    const basisHeads = getHeads(current);
                    const identity = captureProjectRootIdentity();
                    const future = change(clone(current), (document) => {
                        document.tracks.tracks[0]!.clips[0]!.audioBufferId = 'unpublished-future';
                    });
                    const sibling = change(clone(current), (document) => {
                        document.tracks.tracks[0]!.name = 'Peer sibling';
                    });
                    const joined = merge(clone(future), sibling);
                    const peer = view(joined, getHeads(sibling));
                    expect(hasHeads(peer, getHeads(future))).toBe(true);
                    expect(
                        getChangesMetaSince(peer, basisHeads).some((row) => getHeads(future).includes(row.hash))
                    ).toBe(true);
                    runOutsideAutomergeStoragePublisherScope(() => replaceCrdtDocInLineage({ id: 'root', doc: peer }));
                    expect(captureProjectRootIdentity()).toBe(identity);
                    // This retained beforeCommit guard checks the historical view.
                    // It proves traversal scope, not an actual pre-change hook on
                    // that read-only backend. Publication below uses a replica.
                    expect(checkRawOwners()).toBeNull();
                    futureObserved = true;
                    // The candidate opens only after this read-only frontier
                    // has been retained in a writable replica. Preparation is
                    // already frozen, isolating causal scope from #5521 rebase.
                    runOutsideAutomergeStoragePublisherScope(() =>
                        replaceCrdtDocInLineage({ id: 'root', doc: clone(peer) })
                    );
                }
                mutateCrdtDoc({
                    id: docId,
                    changeFn,
                    message,
                    snapshotTransaction,
                    localSlots: changedKeys,
                    beforeChange,
                });
            },
        });
        try {
            const result = await executeAppActionBatch(
                [
                    {
                        type: 'splitClip',
                        payload: { clipId: clip.id, beat: 4, resolvedBeat: 4, rightClipId: 'future-right' },
                    },
                ],
                { source: 'manual', requireCompensation: true }
            );
            expect(futureObserved).toBe(true);
            expect(result.status).toBe('committed');
            const raw = getCrdtDoc<SplitWitnessRoot>('root');
            expect(raw?.tracks.tracks[0]?.name).toBe('Peer sibling');
            expect(raw?.tracks.tracks[0]?.clips).toMatchObject([
                { id: 'clip-1', endBeat: 4, audioBufferId: clip.audioBufferId, audioOffsetSeconds: 0 },
                { id: 'future-right', startBeat: 4, audioBufferId: clip.audioBufferId, audioOffsetSeconds: 2 },
            ]);
            expect(raw && toJS(raw).tracks).toEqual(raw?.tracks);
            expect(trackStore.value?.tracks).toEqual(raw?.tracks.tracks);
            expect(undoStore.value?.past).toHaveLength(1);
        } finally {
            spy.mockRestore();
            registerCrdtStorageRuntime();
            stop();
        }
    });

    it('retains selected source frame 108002 through the real rate2 split, undo and redo', async () => {
        const clip = ClipDummy.create({
            id: 'clip-1',
            trackId: 'track-1',
            startBeat: 0,
            endBeat: 4,
            audioBufferId: 'audio-buffer-1',
            audioOffsetSeconds: 0.25,
            audioOffsetBeats: 0.5,
            stretchMode: 'repitch',
            stretchRatio: 2,
        });
        trackStore.set({
            tracks: [TrackDummy.create({ id: 'track-1', kind: 'audio', clips: [clip] })],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        tempoMapStore.set({
            changes: [
                { id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'tempo-1', beat: 1, tempo: 240, curve: 'instant' },
                { id: 'tempo-2', beat: 2, tempo: 120, curve: 'instant' },
            ],
        });
        const channelData = new Float32Array(192000).fill(-1);
        channelData.fill(1, 108003);
        vi.spyOn(audioBufferCache, 'get').mockReturnValue(makeAudioBuffer(channelData, 48000));
        flushAutomergeStorageWrites();
        const before = structuredClone(trackStore.value!.tracks[0]!.clips);

        const result = await executeAppActionBatch([{ type: 'splitClip', payload: { clipId: 'clip-1', beat: 2.5 } }], {
            source: 'prompt',
            requireCompensation: true,
        });

        expect(result).toMatchObject({ status: 'committed' });
        const after = structuredClone(trackStore.value!.tracks[0]!.clips);
        const right = after.find((candidate) => candidate.id !== 'clip-1');
        expect(right?.startBeat).toBeCloseTo(2.5 + 2 / 48000, 12);
        expect(right?.audioOffsetSeconds).toBe(108002 / 48000);
        expect(Math.floor(right!.audioOffsetSeconds! * 48000)).toBe(108002);

        await undo();
        expect(trackStore.value!.tracks[0]!.clips).toEqual(before);
        await redo();
        expect(trackStore.value!.tracks[0]!.clips).toEqual(after);
        expect(Math.floor(trackStore.value!.tracks[0]!.clips[1]!.audioOffsetSeconds! * 48000)).toBe(108002);
    });

    describe('an audio split', () => {
        beforeEach(() => {
            const clip = ClipDummy.create({
                id: 'clip-1',
                name: 'Audio Intro',
                trackId: 'track-1',
                type: 'audio',
                startBeat: 0,
                endBeat: 8,
                audioBufferId: 'audio-buffer-1',
            });
            const track = TrackDummy.create({ id: 'track-1', name: 'Audio', kind: 'audio', clips: [clip] });
            trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
            const channelData = new Float32Array(700).fill(1);
            channelData.fill(-1, 251);
            vi.spyOn(audioBufferCache, 'get').mockReturnValue(makeAudioBuffer(channelData, 100));
            flushAutomergeStorageWrites();
        });

        // Red when an audio split accepts note ids it will never create: a committed split would then
        // carry receipt bindings for notes that do not exist.
        it('is refused when it carries note ids no MIDI note will take', async () => {
            const result = await executeAppActionBatch(
                [{ type: 'splitClip', payload: { clipId: 'clip-1', beat: 4, targetNoteIds: ['note-phantom'] } }],
                { source: 'prompt', requireCompensation: true }
            );

            expect(result).not.toMatchObject({ status: 'committed' });
            expect(trackStore.value!.tracks[0]!.clips).toMatchObject([{ id: 'clip-1', startBeat: 0, endBeat: 8 }]);
        });

        it('still commits without note ids', async () => {
            const result = await executeAppActionBatch(
                [{ type: 'splitClip', payload: { clipId: 'clip-1', beat: 4 } }],
                {
                    source: 'prompt',
                    requireCompensation: true,
                }
            );

            expect(result).toMatchObject({ status: 'committed' });
            expect(trackStore.value!.tracks[0]!.clips).toHaveLength(2);
        });

        it('refuses to split a copy duplicated in the same batch before it can clear cloned satellites', async () => {
            setEnvelope('clip-1', {
                clipId: 'clip-1',
                enabled: true,
                points: [
                    { id: 'p1', beatOffset: 0, gainDb: -6 },
                    { id: 'p2', beatOffset: 6, gainDb: 0 },
                ],
            });
            automationStore.set({
                lanes: [
                    {
                        id: 'lane-clip-1',
                        trackId: 'track-1',
                        clipId: 'clip-1',
                        parameterId: 'gain',
                        parameterName: 'Gain',
                        points: [
                            { id: 'ap1', beat: 0, value: 0.25, curve: 'linear', tension: 0 },
                            { id: 'ap2', beat: 6, value: 0.75, curve: 'linear', tension: 0 },
                        ],
                        objects: [],
                        visible: true,
                        enabled: true,
                        collapsed: false,
                        minValue: 0,
                        maxValue: 1,
                    },
                ],
            });
            flushAutomergeStorageWrites();
            const sourceGainEnvelope = structuredClone(readClipSatelliteEntry('clip-1').gainEnvelope);
            const sourceLanes = structuredClone(automationStore.value!.lanes);

            const result = await executeAppActionBatch(
                [
                    {
                        type: 'duplicateClipAt',
                        payload: {
                            clipId: 'clip-1',
                            destinationTrackId: 'track-1',
                            startBeat: 8,
                            targetClipId: 'copy-1',
                        },
                    },
                    {
                        type: 'splitClip',
                        payload: { clipId: 'copy-1', beat: 12, resolvedBeat: 12, rightClipId: 'right-1' },
                    },
                ],
                { source: 'manual', requireCompensation: true }
            );

            expect(result.status, result.status === 'rejected' ? result.reason : undefined).toBe('rejected');
            expect(result.status === 'rejected' ? result.reason : '').toContain('splitClip');
            expect(trackStore.value!.tracks[0]!.clips.map((clip) => clip.id)).toEqual(['clip-1']);
            expect(readClipSatelliteEntry('clip-1').gainEnvelope).toEqual(sourceGainEnvelope);
            expect(automationStore.value?.lanes).toEqual(sourceLanes);

            const duplicateResult = await executeAppActionBatch(
                [
                    {
                        type: 'duplicateClipAt',
                        payload: {
                            clipId: 'clip-1',
                            destinationTrackId: 'track-1',
                            startBeat: 8,
                            targetClipId: 'copy-1',
                        },
                    },
                ],
                { source: 'manual' }
            );
            expect(
                duplicateResult.status,
                duplicateResult.status === 'rejected' ? duplicateResult.reason : undefined
            ).toBe('committed');
            expect(trackStore.value!.tracks[0]!.clips.map((clip) => clip.id)).toEqual(['clip-1', 'copy-1']);
            expect(readClipSatelliteEntry('copy-1').gainEnvelope?.points).toEqual(sourceGainEnvelope?.points);
            const copiedLanes = automationStore.value?.lanes.filter((lane) => lane.clipId === 'copy-1') ?? [];
            expect(copiedLanes).toHaveLength(1);
            expect(copiedLanes[0]?.points).toEqual(sourceLanes[0]!.points);
        });
    });

    it('round-trips gain envelope and warp state exactly through split, undo, and redo', async () => {
        const clip = ClipDummy.create({
            id: 'clip-1',
            name: 'Audio Intro',
            trackId: 'track-1',
            type: 'audio',
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'audio-buffer-1',
        });
        const track = TrackDummy.create({ id: 'track-1', name: 'Audio', kind: 'audio', clips: [clip] });
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
        // Snap fixture shared with the tempo tests above: beat 4 snaps to 5.
        const channelData = new Float32Array(700).fill(1);
        channelData.fill(-1, 251);
        vi.spyOn(audioBufferCache, 'get').mockReturnValue(makeAudioBuffer(channelData, 100));

        setWarpState('clip-1', {
            enabled: true,
            stretchMode: 'phase-vocoder',
            originalTempo: 120,
            markers: [
                { id: 'w-left', originalBeat: 3, warpedBeat: 3.25 },
                { id: 'w-right', originalBeat: 7, warpedBeat: 7.5 },
            ],
        });
        setEnvelope('clip-1', {
            clipId: 'clip-1',
            enabled: true,
            points: [
                { id: 'p0', beatOffset: 0, gainDb: 0 },
                { id: 'p6', beatOffset: 6, gainDb: -12 },
            ],
        });
        flushAutomergeStorageWrites();
        const satellitesBefore = serializeClipSatelliteEntries(['clip-1']);

        const result = await executeAppActionBatch([{ type: 'splitClip', payload: { clipId: 'clip-1', beat: 4 } }], {
            source: 'prompt',
            requireCompensation: true,
        });
        expect(result).toMatchObject({ status: 'committed' });
        const rightClip = trackStore.value!.tracks[0]!.clips.find((candidate) => candidate.id !== 'clip-1')!;

        // Split at content seam 5: the left keeps the sub-seam marker, the right
        // inherits the warp setup with the beyond-seam marker; the envelope seam
        // value at clip-relative 5 between (0, 0 dB) and (6, -12 dB) is -10 dB.
        // Both halves keep the whole authored point set — a point beyond a half's
        // own edge is inert, not something the split may discard.
        const partitionedLeft = serializeClipSatelliteEntries(['clip-1']);
        expect(readClipSatelliteEntry('clip-1').warpState?.markers).toEqual([
            { id: 'w-left', originalBeat: 3, warpedBeat: 3.25 },
        ]);
        expect(readClipSatelliteEntry(rightClip.id)).toEqual({
            clipId: rightClip.id,
            gainEnvelope: {
                clipId: rightClip.id,
                enabled: true,
                points: [
                    { id: 'p0', beatOffset: -5, gainDb: 0 },
                    { id: gainSeamPointId(rightClip.id, 'right'), beatOffset: 0, gainDb: -10 },
                    { id: 'p6', beatOffset: 1, gainDb: -12 },
                ],
            },
            warpState: {
                enabled: true,
                markers: [{ id: 'w-right', originalBeat: 7, warpedBeat: 7.5 }],
                stretchMode: 'phase-vocoder',
                originalTempo: 120,
            },
        });
        expect(readClipSatelliteEntry('clip-1').gainEnvelope?.points).toEqual([
            { id: 'p0', beatOffset: 0, gainDb: 0 },
            { id: gainSeamPointId(rightClip.id, 'left'), beatOffset: 5, gainDb: -10 },
            { id: 'p6', beatOffset: 6, gainDb: -12 },
        ]);

        await undo();

        // The source entry is back byte-identically, and the right half's
        // satellites are gone rather than orphaned.
        expect(serializeClipSatelliteEntries(['clip-1'])).toBe(satellitesBefore);
        expect(readClipSatelliteEntry(rightClip.id)).toEqual({
            clipId: rightClip.id,
            gainEnvelope: null,
            warpState: null,
        });

        await redo();

        expect(serializeClipSatelliteEntries(['clip-1'])).toBe(partitionedLeft);
        expect(readClipSatelliteEntry(rightClip.id).gainEnvelope?.points).toEqual([
            { id: 'p0', beatOffset: -5, gainDb: 0 },
            { id: gainSeamPointId(rightClip.id, 'right'), beatOffset: 0, gainDb: -10 },
            { id: 'p6', beatOffset: 1, gainDb: -12 },
        ]);
    });

    it('refuses to undo a bare split once the right half carries an envelope of its own', async () => {
        const clip = ClipDummy.create({
            id: 'clip-1',
            name: 'Audio Intro',
            trackId: 'track-1',
            type: 'audio',
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'audio-buffer-1',
        });
        const track = TrackDummy.create({ id: 'track-1', name: 'Audio', kind: 'audio', clips: [clip] });
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
        flushAutomergeStorageWrites();
        const channelData = new Float32Array(700).fill(1);
        channelData.fill(-1, 251);
        vi.spyOn(audioBufferCache, 'get').mockReturnValue(makeAudioBuffer(channelData, 100));

        const result = await executeAppActionBatch([{ type: 'splitClip', payload: { clipId: 'clip-1', beat: 4 } }], {
            source: 'prompt',
            requireCompensation: true,
        });
        expect(result).toMatchObject({ status: 'committed' });
        const rightClip = trackStore.value!.tracks[0]!.clips.find((candidate) => candidate.id !== 'clip-1')!;
        expect(readClipSatelliteEntry(rightClip.id)).toEqual({
            clipId: rightClip.id,
            gainEnvelope: null,
            warpState: null,
        });

        // The musician draws a curve on the right half after the split. The undo
        // leg owns that clip id, so it must refuse rather than drop the clip and
        // strand the envelope on a dead id.
        setEnvelope(rightClip.id, {
            clipId: rightClip.id,
            enabled: true,
            points: [{ id: 'p-right', beatOffset: 0, gainDb: -4 }],
        });
        flushAutomergeStorageWrites();

        const staleUndoNotification = notifications.length;
        await undo();

        expectWarningNotification(
            staleUndoNotification,
            'Cannot undo "Split clip "Audio Intro" at 2.2.1": project state has changed'
        );
        expect(trackStore.value!.tracks[0]!.clips).toHaveLength(2);
        expect(readClipSatelliteEntry(rightClip.id).gainEnvelope?.points).toEqual([
            { id: 'p-right', beatOffset: 0, gainDb: -4 },
        ]);

        removeEnvelope(rightClip.id);
        flushAutomergeStorageWrites();
        await undo();

        expect(trackStore.value!.tracks[0]!.clips).toMatchObject([{ id: 'clip-1', startBeat: 0, endBeat: 8 }]);
        expect(readClipSatelliteEntry(rightClip.id)).toEqual({
            clipId: rightClip.id,
            gainEnvelope: null,
            warpState: null,
        });
    });

    it('conflicts an audio split when a late take is added to an initially empty takeLaneStore across waitForAutomergeSnapshotTransaction', async () => {
        const clip = ClipDummy.create({
            id: 'clip-1',
            name: 'Audio Intro',
            trackId: 'track-1',
            type: 'audio',
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'audio-buffer-1',
        });
        trackStore.set({
            tracks: [TrackDummy.create({ id: 'track-1', name: 'Audio', kind: 'audio', clips: [clip] })],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        takeLaneStore.set({ lanes: [] });
        flushAutomergeStorageWrites();

        const lateTake = createTake('clip-1', 'Late audio take', 0, 8);
        const originalWait = automergeStorage.waitForAutomergeSnapshotTransaction;
        vi.spyOn(automergeStorage, 'waitForAutomergeSnapshotTransaction').mockImplementationOnce((transaction) => {
            takeLaneStore.set({
                lanes: [
                    {
                        ...createTakeLane('track-1'),
                        takes: [lateTake],
                        activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: lateTake.id }],
                    },
                ],
            });
            return originalWait(transaction);
        });

        const result = await executeAppActionBatch([{ type: 'splitClip', payload: { clipId: 'clip-1', beat: 4 } }], {
            source: 'manual',
            requireCompensation: true,
        });

        expect(result.status).toBe('conflicted');
        expect(trackStore.value?.tracks[0]?.clips).toEqual([clip]);
        expect(takeLaneStore.value?.lanes[0]?.takes).toEqual([lateTake]);
        expect(undoStore.value?.past).toEqual([]);
    });
});
