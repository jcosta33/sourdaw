import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerKernelPorts } from '#/app/registerKernelPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import * as storage from '#/infra/store/storage/createAutomergeStorage';
import { installTransactionalIndexedDb } from '#/infra/testing/installTransactionalIndexedDb';
import { defaultTrackState, trackStore, type Clip, type TrackStoreState } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import {
    captureDurableDocumentWitness,
    clearActionHistory,
    compactProject,
    createCrdtDoc,
    getCrdtDoc,
    loadCrdtProject,
    markActionHistoryEntryReverted,
    mutateCrdtDoc,
    projectCrdtToStores,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    sessionUndoWitnessStampPort,
    transactSnapshot,
} from '#/modules/CrdtDocument/useCases';
import { defaultMidiStoreState, midiStore, type MidiStoreState } from '#/modules/MIDI/stores';
import {
    defaultTransportState,
    isTempoAudioSourcePromotion,
    readSecondsAtBeat,
    readTempoAtBeat,
    tempoMapStore,
    transportStore,
} from '#/modules/Transport/stores';
import { resolveAudioUnwrappedOffsetSeconds } from '#/utils/audioSourceTime';
import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { AppActionCommittedError, AppActionConflictError } from '../../errors/AppActionExecutionError';
import { clearHandlerRegistry } from '../../stores/handlerRegistry';
import { macroStore } from '../../stores/macroStore';
import { undoStore } from '../../stores/undoStore';
import { undoTreeStore } from '../../stores/undoTree';
import { setActionHistoryMetadataPort } from '../actionHistoryMetadataPort';
import { clearUndoHistory } from '../clearUndoHistory';
import { executeAppAction } from '../executeAppAction';
import { getActionReplayStatus } from '../getActionReplayStatus';
import { recordAction } from '../macro/recording/recordAction';
import { reconcileSessionUndoForProject } from '../reconcileSessionUndoForProject';
import { redo } from '../redo';
import { registerProductionCommandHandlers } from '../registerProductionCommandHandlers';
import { revertAction } from '../revertAction';
import { stampSessionUndoWitness } from '../stampSessionUndoWitness';
import { undo } from '../undo';
import { rebuildTreeFromPast } from '../undoTree/rebuildTreeFromPast';

beforeAll(() => {
    fillActionDispatchRegisteredPorts();
});

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('../macro/recording/recordAction', async (importOriginal) => {
    const original = await importOriginal<typeof import('../macro/recording/recordAction')>();
    return { recordAction: vi.fn(original.recordAction) };
});

registerKernelPorts();

const SESSION_KEY = 'sourdaw-undo-session';
const PROJECT_ID = 'exact-midi-row-replay';
const CLIP_ID = 'phrase';
let indexedDb: ReturnType<typeof installTransactionalIndexedDb>;
let unsubscribe: () => void;

function register(): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
    reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
}

function seed(loopLength?: number, type: 'audio' | 'midi' = 'midi', loopEnabled = true): void {
    const clip: Clip = {
        id: CLIP_ID,
        trackId: 'keys',
        name: 'Fractional phrase',
        type,
        startBeat: 0,
        endBeat: 8,
        midiOffsetBeats: 0,
        audioOffsetBeats: 0,
        loopEnabled,
        loopOriginBeat: 0,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '',
        locked: false,
        muted: false,
    };
    if (loopLength !== undefined) {
        clip.loopLength = loopLength;
    }
    const track = createTrack({ id: 'keys', name: 'Keys', kind: type, withoutDefaultDevice: true });
    trackStore.set({
        ...defaultTrackState,
        tracks: [{ ...track, clips: [clip, { ...clip, id: 'other', startBeat: 16, endBeat: 24 }] }],
    });
    midiStore.set({
        ...defaultMidiStoreState,
        notesByClipId: {
            [CLIP_ID]: [{ id: 'note', startBeat: 0.1, pitch: 60, duration: 0.25, velocity: 100, probability: 0.4 }],
        },
        ccByClipId: { [CLIP_ID]: [{ id: 'cc', beat: 0.1, controller: 64, value: 127, channel: 2 }] },
        pitchBendByClipId: { [CLIP_ID]: [{ id: 'bend', beat: 0.1, value: 1024, channel: 3 }] },
    });
    storage.flushAutomergeStorageWrites();
}

function slip(offset = -1): AppAction {
    return { type: 'slipClipContent', payload: { clipId: CLIP_ID, clipType: 'midi', offset } };
}
function trim(newStartBeat = 2): AppAction {
    return { type: 'trimClipStart', payload: { clipId: CLIP_ID, newStartBeat } };
}
function readClip(): Clip {
    const clip = trackStore.value?.tracks[0]?.clips.find((candidate) => candidate.id === CLIP_ID);
    if (!clip) {
        throw new Error('Expected the phrase clip');
    }
    return clip;
}
function readRows() {
    storage.flushAutomergeStorageWrites();
    const raw = getCrdtDoc<{ midi: MidiStoreState }>('root')?.midi;
    expect(raw).toEqual(midiStore.value);
    return structuredClone(midiStore.value);
}
function beats(): number[] {
    const rows = readRows();
    return [
        rows!.notesByClipId[CLIP_ID]![0]!.startBeat,
        rows!.ccByClipId[CLIP_ID]![0]!.beat,
        rows!.pitchBendByClipId[CLIP_ID]![0]!.beat,
    ];
}
async function settleMirror(): Promise<void> {
    storage.flushAutomergeStorageWrites();
    stampSessionUndoWitness();
    await vi.waitFor(() => {
        expect(storage.countPendingAutomergeStorageWrites()).toBe(0);
        const mirror = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? '{}');
        expect(mirror.witness).toBe(captureDurableDocumentWitness());
    });
}
async function settleEmptyTempoFixture(): Promise<void> {
    await vi.waitFor(() => {
        storage.flushAutomergeStorageWrites();
        expect(storage.countPendingAutomergeStorageWrites()).toBe(0);
        expect(getCrdtDoc('root')).toMatchObject({ tempoMap: tempoMapStore.value });
    });
}

let settleAfterCase: () => Promise<void> = settleMirror;

async function saveAndReload(): Promise<void> {
    await settleMirror();
    const before = readRows();
    const past = undoStore.value?.past.length;
    const future = undoStore.value?.future.length;
    await compactProject();
    const mirror = sessionStorage.getItem(SESSION_KEY);
    removeCrdtDoc('root');
    createCrdtDoc('root');
    await expect(loadCrdtProject()).resolves.toBe(true);
    projectCrdtToStores({ resetProjections: true });
    sessionStorage.setItem(SESSION_KEY, mirror!);
    register();
    expect(undoStore.value?.past).toHaveLength(past!);
    expect(undoStore.value?.future).toHaveLength(future!);
    expect(readRows()).toEqual(before);
    undoTreeStore.set({ enabled: true, tree: rebuildTreeFromPast(undoStore.value?.past ?? []) });
    await settleMirror();
}
function snapshot() {
    return {
        raw: JSON.stringify(getCrdtDoc('root')),
        tracks: structuredClone(trackStore.value),
        midi: structuredClone(midiStore.value),
        history: structuredClone(undoStore.value),
        tree: structuredClone(undoTreeStore.value),
        mirror: sessionStorage.getItem(SESSION_KEY),
    };
}
function peerRows(change: (state: MidiStoreState) => void): void {
    mutateCrdtDoc<{ midi: MidiStoreState }>({ id: 'root', changeFn: (document) => change(document.midi) });
    projectCrdtToStores({ resetProjections: true });
}

type TempoMacroKind = 'base' | 'targeted' | 'add' | 'update' | 'remove' | 'replace' | 'collision';
function tempoMacroRequest(kind: TempoMacroKind): AppAction {
    if (kind === 'base') {
        return { type: 'setTempo', payload: { bpm: 60 } };
    }
    if (kind === 'targeted') {
        return { type: 'setTempo', payload: { bpm: 60, tempoChangeId: 'original-row' } };
    }
    if (kind === 'add' || kind === 'collision') {
        return { type: 'editTempoMap', payload: { edit: { type: 'add', beat: 4, tempo: 60 } } };
    }
    if (kind === 'replace') {
        return {
            type: 'editTempoMap',
            payload: {
                edit: {
                    type: 'replace',
                    changes: [
                        { beat: 6, tempo: 60, curve: 'instant' },
                        { beat: 10, tempo: 100, curve: 'instant' },
                    ],
                },
            },
        };
    }
    if (kind === 'remove') {
        return { type: 'editTempoMap', payload: { edit: { type: 'remove', id: 'original-row' } } };
    }
    return { type: 'editTempoMap', payload: { edit: { type: 'update', id: 'original-row', tempo: 60 } } };
}
function tempoProduct() {
    return {
        tracks: structuredClone(trackStore.value),
        tempo: transportStore.value?.tempo,
        map: structuredClone(tempoMapStore.value),
    };
}
async function recordTempoMacro(kind: TempoMacroKind) {
    await executeAppAction({ type: 'startMacroRecording' });
    const options = kind === 'add' ? { replaysRecordedAction: true } : undefined;
    await executeAppAction(tempoMacroRequest(kind), options);
    await settleMirror();
    const id = actionHistoryStore.value?.entries.at(-1)?.id;
    if (!id) {
        throw new Error('Expected settled tempo history');
    }
    await expect(revertAction(id)).resolves.toEqual({ status: 'executed' });
    if (kind === 'remove' || kind === 'replace' || kind === 'collision') {
        await executeAppAction({
            type: 'editTempoMap',
            payload: { edit: { type: 'update', id: 'original-row', tempo: 75 } },
        });
    }
    await executeAppAction({ type: 'stopMacroRecording', payload: { name: 'Tempo edit and reverse' } });
    const recorded = macroStore.value?.macros[0];
    if (!recorded) {
        throw new Error('Expected saved tempo macro');
    }
    const serialized = JSON.stringify(recorded);
    const saved: typeof recorded = JSON.parse(serialized);
    macroStore.set({ macros: [saved], recording: false, currentRecording: [] });
    return { saved, serialized };
}
async function roundTripMacroHistory(
    before: ReturnType<typeof tempoProduct>,
    after: ReturnType<typeof tempoProduct>,
    pastLength: number
) {
    await saveAndReload();
    while ((undoStore.value?.past.length ?? 0) > pastLength) {
        const length = undoStore.value?.past.length ?? 0;
        await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
        expect(undoStore.value?.past.length).toBeLessThan(length);
    }
    expect(tempoProduct()).toEqual(before);
    await saveAndReload();
    while ((undoStore.value?.future.length ?? 0) > 0) {
        const length = undoStore.value?.future.length ?? 0;
        await redo();
        expect(undoStore.value?.future.length).toBeLessThan(length);
    }
    expect(tempoProduct()).toEqual(after);
}

async function recordFirstTempoMacro() {
    settleAfterCase = settleEmptyTempoFixture;
    seed(8, 'audio');
    transportStore.set({ ...defaultTransportState, tempo: 120 });
    tempoMapStore.set({ changes: [] });
    await settleEmptyTempoFixture();
    await executeAppAction({ type: 'startMacroRecording' });
    await executeAppAction({ type: 'editTempoMap', payload: { edit: { type: 'add', beat: 8, tempo: 150 } } });
    await settleMirror();
    const entry = actionHistoryStore.value?.entries.at(-1);
    if (!entry) {
        throw new Error('Expected tempo Add action history');
    }
    expect(await revertAction(entry.id)).toEqual({ status: 'executed' });
    await executeAppAction({ type: 'stopMacroRecording', payload: { name: 'Tempo Add and revert' } });
    const recorded = macroStore.value?.macros.at(-1);
    if (!recorded) {
        throw new Error('Expected recorded tempo macro');
    }
    const serialized = JSON.stringify(recorded);
    const macro: typeof recorded = JSON.parse(serialized);
    macroStore.set({ macros: [macro], recording: false, currentRecording: [] });
    clearUndoHistory();
    return { macro, serialized };
}

describe('exact row captures through real Command history and persistence (#5695)', () => {
    beforeAll(() => {
        indexedDb = installTransactionalIndexedDb();
        unsubscribe = actionHistoryStore.subscribe(() => undefined);
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        sessionUndoWitnessStampPort.setProvider(stampSessionUndoWitness);
    });
    beforeEach(async () => {
        settleAfterCase = settleMirror;
        vi.clearAllMocks();
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        clearUndoHistory();
        clearHandlerRegistry();
        sessionStorage.removeItem(SESSION_KEY);
        resetCrdtProjectAuthority('exact MIDI row replay');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        await compactProject();
        clearActionHistory();
        register();
    });
    afterEach(async () => {
        registerCrdtStorageRuntime();
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        await settleAfterCase();
        clearUndoHistory();
        clearHandlerRegistry();
        removeCrdtDoc('root');
        sessionStorage.removeItem(SESSION_KEY);
    });
    afterAll(async () => {
        unsubscribe();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        await indexedDb.dispose();
    });

    it.each([
        { name: 'empty', original: [] },
        { name: 'unrelated', original: [{ id: 'other', beat: 20, tempo: 90, curve: 'instant' as const }] },
        { name: 'occupied', original: [{ id: 'occupied', beat: 8, tempo: 90, curve: 'linear' as const }] },
    ])('replays paired Add and revert on $name destination', async ({ original }) => {
        const { macro, serialized } = await recordFirstTempoMacro();
        tempoMapStore.set({ changes: original });
        await settleEmptyTempoFixture();
        clearUndoHistory();

        await executeAppAction({ type: 'playMacro', payload: { macroId: macro.id } });
        expect(tempoMapStore.value?.changes).toEqual(original);
        expect(getCrdtDoc('root')).toMatchObject({ tempoMap: { changes: original } });
        expect(JSON.stringify(macroStore.value?.macros.at(-1))).toBe(serialized);
        expect(undoStore.value?.past).toHaveLength(2);
        expect((await undo()).headConsumed).toBe(true);
        const forwardRows = structuredClone(tempoMapStore.value?.changes);
        expect((await undo()).headConsumed).toBe(true);
        expect(tempoMapStore.value?.changes).toEqual(original);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(2);
        await redo();
        expect(tempoMapStore.value?.changes).toEqual(forwardRows);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(1);
        await redo();
        expect(undoStore.value?.future).toHaveLength(0);
        expect(undoStore.value?.past).toHaveLength(2);
        expect(tempoMapStore.value?.changes).toEqual(original);
    });

    it('keeps an identical occupied row and empty history on macro replay', async () => {
        const { macro } = await recordFirstTempoMacro();
        const original = [{ id: 'occupied', beat: 8, tempo: 150, curve: 'instant' as const }];
        tempoMapStore.set({ changes: original });
        await settleEmptyTempoFixture();
        clearUndoHistory();

        await executeAppAction({ type: 'playMacro', payload: { macroId: macro.id } });
        expect(tempoMapStore.value?.changes).toEqual(original);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(0);
    });

    it('retains the original inverse after later Adds reuse the target ID', async () => {
        settleAfterCase = settleEmptyTempoFixture;
        seed(8, 'audio');
        transportStore.set({ ...defaultTransportState, tempo: 120 });
        tempoMapStore.set({ changes: [] });
        await settleEmptyTempoFixture();
        await executeAppAction({ type: 'startMacroRecording' });
        await executeAppAction({ type: 'editTempoMap', payload: { edit: { type: 'add', beat: 8, tempo: 150 } } });
        const entry = actionHistoryStore.value?.entries.at(-1);
        if (!entry) {
            throw new Error('Expected tempo Add action history');
        }
        await executeAppAction({ type: 'editTempoMap', payload: { edit: { type: 'add', beat: 8, tempo: 160 } } });
        await executeAppAction({ type: 'editTempoMap', payload: { edit: { type: 'add', beat: 8, tempo: 150 } } });
        expect(await revertAction(entry.id)).toEqual({ status: 'executed' });
        await executeAppAction({ type: 'stopMacroRecording', payload: { name: 'Repeated target' } });
        const macro = macroStore.value?.macros.at(-1);
        if (!macro) {
            throw new Error('Expected recorded tempo macro');
        }
        clearUndoHistory();
        await executeAppAction({ type: 'playMacro', payload: { macroId: macro.id } });
        expect(tempoMapStore.value?.changes).toEqual([]);
        expect(getCrdtDoc('root')).toMatchObject({ tempoMap: { changes: [] } });
    });

    it('rolls back both tempo steps when a later macro step fails', async () => {
        const { macro } = await recordFirstTempoMacro();
        macroStore.set({
            macros: [
                {
                    ...macro,
                    actions: [
                        ...macro.actions,
                        { type: 'editTempoMap', payload: { edit: { type: 'add', beat: -1, tempo: 150 } } },
                    ],
                },
            ],
            recording: false,
            currentRecording: [],
        });
        await expect(executeAppAction({ type: 'playMacro', payload: { macroId: macro.id } })).rejects.toThrow();
        expect(tempoMapStore.value?.changes).toEqual([]);
        expect(getCrdtDoc('root')).toMatchObject({ tempoMap: { changes: [] } });
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it('rejects a saved inverse with a different valid source capture and rolls back', async () => {
        const { macro } = await recordFirstTempoMacro();
        const forward = macro.actions[0];
        const inverse = macro.actions[1];
        if (!forward || !inverse || inverse.type !== 'restoreTempoMapEdit') {
            throw new Error('Expected captured tempo inverse');
        }
        const mismatched = structuredClone(inverse);
        mismatched.payload.audioSourcePromotion = {
            ...mismatched.payload.audioSourcePromotion,
            clips: [
                {
                    trackId: 'other',
                    collection: 'active',
                    alternativeId: 'main',
                    clipId: 'other-clip',
                    inputs: { startBeat: 0, endBeat: 8 },
                    before: {},
                    after: { audioOffsetSeconds: 1, audioUnwrappedOffsetSeconds: 1 },
                },
            ],
        };
        expect(isTempoAudioSourcePromotion(mismatched.payload.audioSourcePromotion)).toBe(true);
        const serialized = JSON.stringify({ ...macro, actions: [forward, mismatched] });
        const saved: typeof macro = JSON.parse(serialized);
        macroStore.set({ macros: [saved], recording: false, currentRecording: [] });
        const beforeTracks = structuredClone(trackStore.value);
        const beforeRawTracks = structuredClone(getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks);
        await expect(executeAppAction({ type: 'playMacro', payload: { macroId: macro.id } })).rejects.toThrow(
            'Missing replayed tempo Add'
        );
        expect(tempoMapStore.value?.changes).toEqual([]);
        expect(trackStore.value).toEqual(beforeTracks);
        expect(getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks).toEqual(beforeRawTracks);
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it('records and replays the undoable reverse generated by a macro', async () => {
        const { macro } = await recordFirstTempoMacro();
        await executeAppAction({ type: 'startMacroRecording' });
        await executeAppAction({ type: 'playMacro', payload: { macroId: macro.id } });
        await executeAppAction({ type: 'stopMacroRecording', payload: { name: 'Recorded replay' } });
        const second = macroStore.value?.macros.at(-1);
        if (!second) {
            throw new Error('Expected recorded replay');
        }
        expect(second.actions).toHaveLength(2);
        clearUndoHistory();
        await executeAppAction({ type: 'playMacro', payload: { macroId: second.id } });
        expect(tempoMapStore.value?.changes).toEqual([]);
        expect(undoStore.value?.past).toHaveLength(2);
    });

    it('keeps a legacy raw macro Add as a single row', async () => {
        settleAfterCase = settleEmptyTempoFixture;
        seed(8, 'audio');
        tempoMapStore.set({ changes: [] });
        await settleEmptyTempoFixture();
        macroStore.set({
            macros: [
                {
                    id: 'legacy',
                    name: 'Legacy',
                    createdAt: 0,
                    actions: [{ type: 'editTempoMap', payload: { edit: { type: 'add', beat: 8, tempo: 150 } } }],
                },
            ],
            recording: false,
            currentRecording: [],
        });
        await executeAppAction({ type: 'playMacro', payload: { macroId: 'legacy' } });
        expect(tempoMapStore.value?.changes).toEqual([
            { id: expect.any(String), beat: 8, tempo: 150, curve: 'instant' },
        ]);
    });

    it('keeps a legacy captured single-row macro Add as a single row', async () => {
        settleAfterCase = settleEmptyTempoFixture;
        seed(8, 'audio');
        tempoMapStore.set({ changes: [] });
        await settleEmptyTempoFixture();
        macroStore.set({
            macros: [
                {
                    id: 'legacy-capture',
                    name: 'Legacy capture',
                    createdAt: 0,
                    actions: [
                        {
                            type: 'editTempoMap',
                            payload: {
                                edit: { type: 'add', beat: 8, tempo: 150 },
                                rowPlan: {
                                    operation: 'add',
                                    before: [],
                                    after: [{ id: 'old', beat: 8, tempo: 150, curve: 'instant' }],
                                    order: [{ beat: 8, before: [], after: ['old'] }],
                                    collision: { beat: 8, targetId: null },
                                },
                                audioSourcePromotion: {
                                    version: 1,
                                    clips: [],
                                    takes: [],
                                    regions: [],
                                    gaps: [],
                                    gapFieldPresence: [],
                                },
                            },
                        },
                    ],
                },
            ],
            recording: false,
            currentRecording: [],
        });
        await executeAppAction({ type: 'playMacro', payload: { macroId: 'legacy-capture' } });
        expect(tempoMapStore.value?.changes).toEqual([
            { id: expect.any(String), beat: 8, tempo: 150, curve: 'instant' },
        ]);
    });

    it('restores the exact legacy source after paired macro replay and history round trip', async () => {
        const { macro } = await recordFirstTempoMacro();
        reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
        const before = tempoProduct();
        const original = structuredClone(readClip());
        const rawBefore = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks[0]?.clips[0];
        if (!rawBefore) {
            throw new Error('Expected raw source clip');
        }
        expect(Object.hasOwn(original, 'audioUnwrappedOffsetSeconds')).toBe(false);
        expect(Object.hasOwn(rawBefore, 'audioUnwrappedOffsetSeconds')).toBe(false);
        const sourceTempo = readTempoAtBeat({ beat: original.startBeat });
        const sourceSeconds = resolveAudioUnwrappedOffsetSeconds(original, sourceTempo);
        const pastLength = undoStore.value?.past.length ?? 0;

        await executeAppAction({ type: 'playMacro', payload: { macroId: macro.id } });
        const after = tempoProduct();
        const restored = readClip();
        const rawAfter = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks[0]?.clips[0];
        if (!rawAfter) {
            throw new Error('Expected restored raw source clip');
        }
        expect(Object.hasOwn(restored, 'audioUnwrappedOffsetSeconds')).toBe(false);
        expect(Object.hasOwn(rawAfter, 'audioUnwrappedOffsetSeconds')).toBe(false);
        expect(restored.loopLength).toBe(original.loopLength);
        expect(resolveAudioUnwrappedOffsetSeconds(restored, readTempoAtBeat({ beat: restored.startBeat }))).toBe(
            sourceSeconds
        );
        expect(after.map).toEqual(before.map);
        expect(undoStore.value?.past).toHaveLength(pastLength + 2);
        await roundTripMacroHistory(before, after, pastLength);
    });

    it('preserves the base tempo and source timing across Add, Undo and Redo', async () => {
        settleAfterCase = settleEmptyTempoFixture;
        seed(8, 'audio');
        transportStore.set({ ...defaultTransportState, tempo: 132 });
        tempoMapStore.set({ changes: [] });
        await settleEmptyTempoFixture();
        const prefixSeconds = readSecondsAtBeat({ beat: 8 });
        await executeAppAction({ type: 'editTempoMap', payload: { edit: { type: 'add', beat: 8, tempo: 150 } } });
        const rows = structuredClone(tempoMapStore.value?.changes);
        expect(rows).toEqual([
            { id: expect.any(String), beat: 0, tempo: 132, curve: 'instant' },
            { id: expect.any(String), beat: 8, tempo: 150, curve: 'instant' },
        ]);
        expect(readTempoAtBeat({ beat: 0 })).toBe(132);
        expect(readTempoAtBeat({ beat: 8 })).toBe(150);
        expect(readSecondsAtBeat({ beat: 8 })).toBeCloseTo(prefixSeconds);
        expect(getCrdtDoc('root')).toMatchObject({ tempoMap: { changes: rows } });
        expect((await undo()).headConsumed).toBe(true);
        expect(tempoMapStore.value?.changes).toEqual([]);
        expect(undoStore.value?.future).toHaveLength(1);
        await redo();
        expect(undoStore.value?.future).toHaveLength(0);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(tempoMapStore.value?.changes).toEqual(rows);
        expect(getCrdtDoc('root')).toMatchObject({ tempoMap: { changes: rows } });
    });

    it.each([undefined, 4])(
        'restores exact intermediate and terminal fractional figures with loopLength=%s',
        async (loopLength) => {
            seed(loopLength);
            const initial = readRows();
            const originalClip = structuredClone(readClip());
            await executeAppAction(slip());
            const afterSlip = readRows();
            const slippedClip = structuredClone(readClip());
            // Fresh MIDI slips rotate via loopOriginBeat and never lift stored rows (#9136).
            expect(beats()).toEqual([0.1, 0.1, 0.1]);
            expect(slippedClip.loopOriginBeat).toBe(-(loopLength ?? 8) + 1);
            await executeAppAction(trim());
            const trimmed = readRows();
            const trimmedClip = structuredClone(readClip());
            expect(undoStore.value?.past).toHaveLength(2);
            expect(undoStore.value?.past.every((entry) => entry.groupId === undefined)).toBe(true);
            await saveAndReload();
            for (let cycle = 0; cycle < 3; cycle += 1) {
                await expect(undo()).resolves.toEqual({ headConsumed: true });
                expect(readRows()).toEqual(afterSlip);
                expect(readClip()).toEqual(slippedClip);
                await expect(undo()).resolves.toEqual({ headConsumed: true });
                expect(readRows()).toEqual(initial);
                expect(readClip()).toEqual(originalClip);
                await saveAndReload();
                await redo();
                expect(readRows()).toEqual(afterSlip);
                expect(readClip()).toEqual(slippedClip);
                await redo();
                expect(readRows()).toEqual(trimmed);
                expect(readClip()).toEqual(trimmedClip);
            }
            expect(notifyUser).not.toHaveBeenCalled();
        }
    );

    it('restores a keyless MIDI clip through null-aware row replay after reload', async () => {
        seed();
        mutateCrdtDoc<{ tracks: TrackStoreState }>({
            id: 'root',
            changeFn: (document) => {
                const clip = document.tracks.tracks[0]!.clips[0]!;
                delete clip.audioOffsetBeats;
                delete clip.midiOffsetBeats;
            },
        });
        projectCrdtToStores({ resetProjections: true });
        const readCoordinates = () => {
            const rows = readRows();
            const projectedClip = readClip();
            const rawClip = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks[0]?.clips.find(
                (candidate) => candidate.id === CLIP_ID
            );
            expect(rawClip).toEqual(projectedClip);
            return { clip: structuredClone(projectedClip), rows };
        };
        const original = readCoordinates();

        await executeAppAction(trim());
        const trimmed = readCoordinates();
        await saveAndReload();
        await expect(undo()).resolves.toEqual({ headConsumed: true });
        const restored = readCoordinates();
        expect(restored).toStrictEqual(original);
        expect(Object.hasOwn(restored.clip, 'audioOffsetBeats')).toBe(false);
        expect(Object.hasOwn(restored.clip, 'midiOffsetBeats')).toBe(false);
        await saveAndReload();
        await redo();
        expect(readCoordinates()).toEqual(trimmed);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it.each(['slip', 'trim'] as const)(
        'keeps peer additions, deletions, moves and properties before both directions of %s',
        async (kind) => {
            seed();
            if (kind === 'trim') {
                await executeAppAction(slip());
            }
            await executeAppAction(kind === 'slip' ? slip() : trim());
            const beforeUndo = readRows()!;
            const target = beforeUndo.notesByClipId[CLIP_ID]![0]!.startBeat;
            peerRows((state) => {
                state.notesByClipId[CLIP_ID]![0]!.velocity = 42;
                state.notesByClipId[CLIP_ID]![0]!.expression = { pressure: [{ offsetBeats: 0.125, value: 0.5 }] };
                state.notesByClipId[CLIP_ID]!.push({
                    id: 'added-before-undo',
                    startBeat: target + 1,
                    pitch: 64,
                    duration: 0.5,
                    velocity: 80,
                });
                state.ccByClipId[CLIP_ID] = [];
                state.pitchBendByClipId[CLIP_ID]![0]!.beat = target + 0.25;
                state.pitchBendByClipId[CLIP_ID]![0]!.value = -2048;
            });
            const peerBeforeUndo = readRows();
            await expect(undo()).resolves.toEqual({ headConsumed: true });
            expect(midiStore.value?.notesByClipId[CLIP_ID]?.[0]).toMatchObject({
                velocity: 42,
                probability: 0.4,
                expression: { pressure: [{ offsetBeats: 0.125, value: 0.5 }] },
            });
            expect(midiStore.value?.ccByClipId[CLIP_ID]).toEqual([]);
            peerRows((state) => {
                state.notesByClipId[CLIP_ID]!.push({
                    id: 'added-before-redo',
                    startBeat: 0.2,
                    pitch: 67,
                    duration: 0.5,
                    velocity: 90,
                });
                state.pitchBendByClipId[CLIP_ID]![0]!.value = 3072;
            });
            const peerBeforeRedo = readRows();
            await saveAndReload();
            await redo();
            const redone = readRows()!;
            expect(redone.notesByClipId[CLIP_ID]?.slice(0, 2)).toEqual(peerBeforeUndo?.notesByClipId[CLIP_ID]);
            expect(redone.ccByClipId[CLIP_ID]).toEqual([]);
            expect(redone.pitchBendByClipId[CLIP_ID]?.[0]).toEqual({
                ...peerBeforeUndo!.pitchBendByClipId[CLIP_ID]![0],
                value: 3072,
            });
            await saveAndReload();
            for (let cycle = 0; cycle < 3; cycle += 1) {
                await expect(undo()).resolves.toEqual({ headConsumed: true });
                expect(readRows()).toEqual(peerBeforeRedo);
                await redo();
                expect(readRows()).toEqual(redone);
            }
            expect(notifyUser).not.toHaveBeenCalled();
        }
    );

    it('captures peer material admitted during the actual snapshot wait', async () => {
        seed();
        let entered!: () => void, release!: () => void, waiting!: () => void;
        const began = new Promise<void>((resolve) => {
            entered = resolve;
        });
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const atWait = new Promise<void>((resolve) => {
            waiting = resolve;
        });
        const originalWait = storage.waitForAutomergeSnapshotTransaction;
        const spy = vi.spyOn(storage, 'waitForAutomergeSnapshotTransaction').mockImplementation((transaction) => {
            waiting();
            return originalWait(transaction);
        });
        const peer = transactSnapshot(async (transaction) => {
            entered();
            await held;
            mutateCrdtDoc<{ midi: MidiStoreState }>({
                id: 'root',
                snapshotTransaction: transaction,
                changeFn: (doc) => {
                    doc.midi.notesByClipId[CLIP_ID]!.push({
                        id: 'admitted',
                        startBeat: 0.1,
                        pitch: 64,
                        duration: 0.5,
                        velocity: 80,
                    });
                },
            });
            projectCrdtToStores({ resetProjections: true });
        });
        await began;
        try {
            const pending = executeAppAction(slip());
            await atWait;
            release();
            await peer;
            await pending;
            const entry = undoStore.value?.past.at(-1);
            expect(
                entry?.kind === 'action' &&
                    entry.inverseAction?.type === 'slipClipContent' &&
                    entry.inverseAction.payload.midiRowCoordinates?.coordinates.some(
                        (row) => row.id === 'admitted' && row.beforeBeat === 0.1
                    )
            ).toBe(true);
            await undo();
            expect(midiStore.value?.notesByClipId[CLIP_ID]?.map((row) => row.startBeat)).toEqual([0.1, 0.1]);
        } finally {
            release();
            spy.mockRestore();
        }
    });

    it('restores capture metadata, document, projections, history, tree and mirror on a real failed storage commit', async () => {
        seed();
        await executeAppAction(slip());
        peerRows((state) => {
            state.notesByClipId[CLIP_ID]!.push({ id: 'peer', startBeat: 9.1, pitch: 64, duration: 0.5, velocity: 80 });
        });
        await settleMirror();
        undoTreeStore.set({ enabled: true, tree: rebuildTreeFromPast(undoStore.value?.past ?? []) });
        const before = snapshot();
        storage.configureAutomergeStoragePort({
            getDoc: (id) => getCrdtDoc<Record<string, unknown>>(id),
            hasDoc: (id) => getCrdtDoc(id) !== undefined,
            getSemanticMessage: () => undefined,
            mutateDoc: () => {
                throw new Error('injected pre-commit storage failure');
            },
        });
        await expect(undo()).rejects.toThrow('injected pre-commit storage failure');
        registerCrdtStorageRuntime();
        await settleMirror();
        expect(snapshot()).toEqual(before);
        await expect(undo()).resolves.toEqual({ headConsumed: true });
        await redo();
        expect(readRows()?.notesByClipId[CLIP_ID]?.[1]?.startBeat).toBe(9.1);
    });

    it('retains reciprocal captures matching the committed product after post-commit bookkeeping fails', async () => {
        seed();
        await executeAppAction(slip());
        await undo();
        peerRows((state) => {
            state.notesByClipId[CLIP_ID]!.push({ id: 'peer', startBeat: 0.2, pitch: 64, duration: 0.5, velocity: 80 });
        });
        const peer = readRows();
        vi.mocked(recordAction).mockImplementationOnce(() => {
            throw new Error('injected post-commit macro failure');
        });
        await expect(redo()).rejects.toBeInstanceOf(AppActionCommittedError);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(0);
        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(readRows()).toEqual(peer);
    });

    it.each(['slip', 'trim'] as const)(
        'refuses an unbound capture added to a fresh %s request before any write',
        async (kind) => {
            seed();
            if (kind === 'trim') {
                await executeAppAction(slip());
            }
            await executeAppAction(kind === 'slip' ? slip() : trim());
            await settleMirror();
            const entry = undoStore.value?.past.at(-1);
            if (
                entry?.kind !== 'action' ||
                (entry.inverseAction?.type !== 'slipClipContent' && entry.inverseAction?.type !== 'trimClipStart')
            ) {
                throw new Error('Expected a coordinate inverse');
            }
            const forged = structuredClone(entry.inverseAction);
            const before = snapshot();
            await expect(executeAppAction(forged)).rejects.toBeInstanceOf(AppActionConflictError);
            await settleMirror();
            expect(snapshot()).toEqual(before);
        }
    );

    it.each(['slip', 'trim'] as const)(
        'refuses malformed bound %s capture without consuming or rewriting pending history',
        async (kind) => {
            seed();
            if (kind === 'trim') {
                await executeAppAction(slip());
            }
            await executeAppAction(kind === 'slip' ? slip() : trim());
            const entry = undoStore.value?.past.at(-1);
            if (
                entry?.kind !== 'action' ||
                (entry.inverseAction?.type !== 'slipClipContent' && entry.inverseAction?.type !== 'trimClipStart')
            ) {
                throw new Error('Expected a coordinate inverse');
            }
            const capture = entry.inverseAction.payload.midiRowCoordinates;
            if (!capture) {
                throw new Error('Expected an executed coordinate capture');
            }
            capture.coordinates[0]!.afterBeat = 99;
            await settleMirror();
            const before = snapshot();
            await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: false });
            await settleMirror();
            expect(snapshot()).toEqual(before);
        }
    );

    it.each(['clip identity', 'redo request', 'opposite displacement', 'anchor'] as const)(
        'excludes an incoherent saved pair with a changed %s',
        async (broken) => {
            seed();
            await executeAppAction(slip());
            await executeAppAction(trim());
            await settleMirror();
            const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY)!);
            const entry = saved.past.at(-1);
            if (broken === 'clip identity') {
                entry.redoAction.payload.clipId = 'other';
            }
            if (broken === 'redo request') {
                entry.redoAction.payload.newStartBeat = 3;
            }
            if (broken === 'opposite displacement') {
                entry.redoAction.payload.midiRowCoordinates.beatDelta = 0;
            }
            if (broken === 'anchor') {
                delete entry.inverseAction.payload.loopOriginBeat;
            }
            const before = readRows();
            const rawBefore = JSON.stringify(getCrdtDoc('root'));
            sessionStorage.setItem(SESSION_KEY, JSON.stringify(saved));
            register();
            expect(undoStore.value?.past).toEqual([]);
            expect(readRows()).toEqual(before);
            expect(JSON.stringify(getCrdtDoc('root'))).toBe(rawBefore);
        }
    );

    it('refuses a malformed saved slip loopOriginBeat during session hydration', async () => {
        seed(4);
        await executeAppAction(slip());
        await settleMirror();
        const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY)!);
        saved.past.at(-1).inverseAction.payload.loopOriginBeat = 'bad-anchor';
        const before = readRows();
        const rawBefore = JSON.stringify(getCrdtDoc('root'));
        sessionStorage.setItem(SESSION_KEY, JSON.stringify(saved));
        register();
        expect(undoStore.value?.past).toEqual([]);
        expect(readRows()).toEqual(before);
        expect(JSON.stringify(getCrdtDoc('root'))).toBe(rawBefore);
    });

    it.each(['expectedLoopOriginBeat', 'expectedOffset'] as const)(
        'refuses a malformed saved slip %s during session hydration',
        async (field) => {
            seed(4);
            await executeAppAction(slip());
            await settleMirror();
            const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY)!);
            saved.past.at(-1).inverseAction.payload[field] = 'bad-value';
            const before = readRows();
            const rawBefore = JSON.stringify(getCrdtDoc('root'));
            sessionStorage.setItem(SESSION_KEY, JSON.stringify(saved));
            register();
            expect(undoStore.value?.past).toEqual([]);
            expect(readRows()).toEqual(before);
            expect(JSON.stringify(getCrdtDoc('root'))).toBe(rawBefore);
        }
    );

    it.each([
        {
            name: 'loopLength',
            seedLoopLength: undefined,
            change: (clip: Clip) => {
                clip.loopLength = 4;
            },
        },
        {
            name: 'duration-derived endBeat',
            seedLoopLength: undefined,
            change: (clip: Clip) => {
                clip.endBeat = 4;
            },
        },
        {
            name: 'loopEnabled false',
            seedLoopLength: 4,
            change: (clip: Clip) => {
                clip.loopEnabled = false;
            },
        },
    ])(
        'refuses a slip redo after %s changes the loop basis (memory and reload)',
        async ({ seedLoopLength, change }) => {
            seed(seedLoopLength);
            await executeAppAction(slip());
            await undo();
            mutateCrdtDoc<{ tracks: TrackStoreState }>({
                id: 'root',
                changeFn: (doc) => {
                    change(doc.tracks.tracks[0]!.clips[0]!);
                },
            });
            projectCrdtToStores({ resetProjections: true });
            await settleMirror();
            const before = snapshot();
            await redo();
            await settleMirror();
            expect(snapshot()).toEqual(before);

            await saveAndReload();
            const beforeReloaded = snapshot();
            await redo();
            await settleMirror();
            expect(snapshot()).toEqual(beforeReloaded);
        }
    );

    it('refuses a replay whose live loop basis no longer matches its reciprocal displacement', async () => {
        seed();
        // Slip rotates via loopOriginBeat without lifting rows (#9136); trim exercises non-zero row shift replay.
        await executeAppAction(slip());
        await executeAppAction(trim());
        await undo();
        mutateCrdtDoc<{ tracks: TrackStoreState }>({
            id: 'root',
            changeFn: (doc) => {
                doc.tracks.tracks[0]!.clips[0]!.loopLength = 4;
            },
        });
        projectCrdtToStores({ resetProjections: true });
        await settleMirror();
        const before = snapshot();
        await redo();
        await settleMirror();
        expect(snapshot()).toEqual(before);
    });

    it.each([
        ['slip', 'same loop'],
        ['trim', 'same loop'],
        ['slip', 'changed loop'],
        ['trim', 'changed loop'],
        ['slip', 'zero hints'],
        ['trim', 'zero hints'],
        ['slip', 'unlooped'],
        ['trim', 'unlooped'],
        ['slip', 'audio'],
        ['trim', 'audio'],
    ] as const)('matches fresh public %s commands for saved macro replay on %s material', async (kind, mode) => {
        const audio = mode === 'audio';
        const zeroSlip = mode === 'zero hints' && kind === 'slip';
        seed(8, audio ? 'audio' : 'midi', !zeroSlip);
        if (zeroSlip || (kind === 'trim' && mode !== 'zero hints' && !audio)) {
            await executeAppAction(slip());
        }
        if (zeroSlip || (mode === 'zero hints' && kind === 'trim')) {
            mutateCrdtDoc<{ tracks: TrackStoreState }>({
                id: 'root',
                changeFn: (document) => {
                    const clip = document.tracks.tracks[0]?.clips.find((candidate) => candidate.id === CLIP_ID);
                    if (!clip) {
                        throw new Error('Expected the recording clip');
                    }
                    clip.loopEnabled = true;
                    delete clip.loopOriginBeat;
                },
            });
            projectCrdtToStores({ resetProjections: true });
        }
        const forwardOffset = zeroSlip ? 1 : -1;
        const previousOffset = zeroSlip ? -1 : 0;
        const freshSlip = (offset: number): AppAction => ({
            type: 'slipClipContent',
            payload: { clipId: CLIP_ID, clipType: audio ? 'audio' : 'midi', offset },
        });
        await executeAppAction({ type: 'startMacroRecording' });
        await executeAppAction(kind === 'slip' ? freshSlip(forwardOffset) : trim());
        // Reversion reads authoritative source owners alongside settled history metadata.
        await settleMirror();
        const id = actionHistoryStore.value?.entries.at(-1)?.id;
        if (!id) {
            throw new Error('Expected an action-history entry to revert');
        }
        await expect(revertAction(id)).resolves.toEqual({ status: 'executed' });
        await executeAppAction({ type: 'stopMacroRecording', payload: { name: 'Edit and reverse' } });
        const recorded = macroStore.value?.macros[0];
        if (!recorded) {
            throw new Error('Expected a saved macro');
        }
        expect(recorded.actions).toHaveLength(2);
        if (!audio) {
            expect(recorded.actions[1]).toMatchObject({ payload: { midiRowCoordinates: expect.any(Object) } });
        }
        if (mode === 'zero hints') {
            expect(recorded.actions[1]).toMatchObject({
                payload: kind === 'slip' ? { rowLiftBeats: 0 } : { midiOffsetBeats: 0, loopOriginBeat: null },
            });
        }
        const serialized = JSON.stringify(recorded);
        const saved: typeof recorded = JSON.parse(serialized);
        macroStore.set({ macros: [saved], recording: false, currentRecording: [] });
        if (mode === 'zero hints' && kind === 'trim') {
            await executeAppAction(slip(5));
        }
        mutateCrdtDoc<{ tracks: TrackStoreState }>({
            id: 'root',
            changeFn: (document) => {
                const clip = document.tracks.tracks[0]?.clips.find((candidate) => candidate.id === CLIP_ID);
                if (!clip) {
                    throw new Error('Expected the current clip');
                }
                clip.loopLength = mode === 'same loop' ? 8 : 4;
                clip.loopEnabled = mode !== 'unlooped';
                if (kind === 'trim') {
                    clip.loopOriginBeat = 3;
                }
            },
        });
        projectCrdtToStores({ resetProjections: true });
        const product = () => ({ rows: readRows(), clip: structuredClone(readClip()) });

        for (let playback = 0; playback < 2; playback += 1) {
            peerRows((state) => {
                state.notesByClipId[CLIP_ID]![0]!.startBeat += playback * 0.125;
                state.notesByClipId[CLIP_ID]![0]!.velocity = 42 + playback;
                state.notesByClipId[CLIP_ID]![0]!.expression = { pressure: [{ offsetBeats: 0.125, value: 0.5 }] };
                state.notesByClipId[CLIP_ID]!.push({
                    id: `new-peer-${playback}`,
                    startBeat: 0.2 + playback,
                    pitch: 64,
                    duration: 0.5,
                    velocity: 80,
                });
                state.ccByClipId[CLIP_ID] = [
                    { id: 'peer-cc', beat: 0.3 + playback, controller: 1, value: 42, channel: 2 },
                ];
                state.pitchBendByClipId[CLIP_ID]![0]!.beat += 0.25;
                state.pitchBendByClipId[CLIP_ID]![0]!.value = -2048;
                state.notesByClipId.other = [
                    { id: 'unrelated', startBeat: 0.1, pitch: 67, duration: 0.5, velocity: 90 },
                ];
            });
            const before = product();
            const pastLength = undoStore.value!.past.length;
            // Independent real producers use only public request fields. Undo
            // their own executions to restore the identical macro prestate.
            await executeAppAction(kind === 'slip' ? freshSlip(forwardOffset) : trim(2));
            const freshFirst = product();
            await executeAppAction(kind === 'slip' ? freshSlip(previousOffset) : trim(0));
            const freshSecond = product();
            await saveAndReload();
            await expect(undo()).resolves.toEqual({ headConsumed: true });
            expect(product()).toEqual(freshFirst);
            await saveAndReload();
            await expect(undo()).resolves.toEqual({ headConsumed: true });
            expect(product()).toEqual(before);
            expect(undoStore.value?.past).toHaveLength(pastLength);

            await executeAppAction({ type: 'playMacro', payload: { macroId: saved.id } });
            expect(product()).toEqual(freshSecond);
            expect(undoStore.value?.past).toHaveLength(pastLength + 2);
            const replayedEntries = undoStore.value!.past.slice(-2);
            expect(replayedEntries.every((entry) => entry.groupId === undefined)).toBe(true);
            expect(JSON.stringify(macroStore.value?.macros[0])).toBe(serialized);
            await saveAndReload();
            await expect(undo()).resolves.toEqual({ headConsumed: true });
            expect(product()).toEqual(freshFirst);
            expect(undoStore.value?.past).toHaveLength(pastLength + 1);
            await saveAndReload();
            await expect(undo()).resolves.toEqual({ headConsumed: true });
            expect(product()).toEqual(before);
            expect(undoStore.value?.past).toHaveLength(pastLength);
            expect(undoStore.value?.future).toHaveLength(2);
            await saveAndReload();
            await redo();
            expect(product()).toEqual(freshFirst);
            await saveAndReload();
            await redo();
            expect(product()).toEqual(freshSecond);
            expect(undoStore.value?.past).toHaveLength(pastLength + 2);
            expect(undoStore.value?.future).toHaveLength(0);
        }
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it.each([
        [0, 0, 99],
        [2, 1, 99],
    ] as const)(
        'uses authoritative captured audio U=%s E=%s over stale q=%s for a saved inverse macro',
        async (unwrapped, entry, staleBeat) => {
            seed(8, 'audio');
            transportStore.set({ ...defaultTransportState, tempo: 120 });
            tempoMapStore.set({ changes: [] });
            mutateCrdtDoc<{ tracks: TrackStoreState }>({
                id: 'root',
                changeFn: (document) => {
                    const clip = document.tracks.tracks[0]!.clips[0]!;
                    clip.audioOffsetBeats = staleBeat;
                    clip.audioOffsetSeconds = entry;
                    clip.audioUnwrappedOffsetSeconds = unwrapped;
                    clip.audioLoopStartSeconds = 0;
                    clip.audioLoopPassEntrySeconds = entry;
                    clip.audioLoopPassOriginBeat = 0;
                },
            });
            projectCrdtToStores({ resetProjections: true });
            const freshSlip = (offset: number): AppAction => ({
                type: 'slipClipContent',
                payload: { clipId: CLIP_ID, clipType: 'audio', offset },
            });
            await executeAppAction({ type: 'startMacroRecording' });
            await executeAppAction(freshSlip(-1));
            await settleMirror();
            const id = actionHistoryStore.value?.entries.at(-1)?.id;
            if (!id) {
                throw new Error('Expected audio source history');
            }
            await expect(revertAction(id)).resolves.toEqual({ status: 'executed' });
            await executeAppAction({ type: 'stopMacroRecording', payload: { name: 'Canonical source inverse' } });
            const recorded = macroStore.value?.macros[0];
            if (!recorded) {
                throw new Error('Expected source macro');
            }
            const serialized = JSON.stringify(recorded);
            const saved: typeof recorded = JSON.parse(serialized);
            macroStore.set({ macros: [saved], recording: false, currentRecording: [] });
            mutateCrdtDoc<{ tracks: TrackStoreState }>({
                id: 'root',
                changeFn: (document) => {
                    document.tracks.tracks[0]!.clips[0]!.loopLength = 4;
                },
            });
            projectCrdtToStores({ resetProjections: true });
            for (let playback = 0; playback < 2; playback += 1) {
                await settleMirror();
                const before = structuredClone(readClip());
                await executeAppAction(freshSlip(-1));
                const first = structuredClone(readClip());
                await settleMirror();
                await executeAppAction(freshSlip(unwrapped * 2));
                const expected = structuredClone(readClip());
                await settleMirror();
                await expect(undo()).resolves.toEqual({ headConsumed: true });
                expect(readClip()).toEqual(first);
                await settleMirror();
                await expect(undo()).resolves.toEqual({ headConsumed: true });
                expect(readClip()).toEqual(before);
                await executeAppAction({ type: 'playMacro', payload: { macroId: saved.id } });
                expect(readClip()).toEqual(expected);
                expect(readClip().audioUnwrappedOffsetSeconds).toBe(unwrapped);
                expect(readClip().audioOffsetBeats).toBe(unwrapped * 2);
                expect(JSON.stringify(macroStore.value?.macros[0])).toBe(serialized);
            }
        }
    );

    it.each(['base', 'targeted', 'add', 'update', 'remove', 'replace', 'collision'] as const)(
        'replays saved %s tempo intent twice with current source capture and actual row aliases',
        async (kind) => {
            seed(8, 'audio');
            transportStore.set({ ...defaultTransportState, tempo: 120, playheadPosition: 0 });
            let rows: NonNullable<typeof tempoMapStore.value>['changes'] = [];
            if (kind !== 'base' && kind !== 'add') {
                rows = [
                    { id: 'original-row', beat: 4, tempo: 90, curve: 'instant' },
                    { id: 'unrelated-row', beat: 12, tempo: 150, curve: 'instant' },
                ];
            }
            tempoMapStore.set({ changes: rows });
            await settleMirror();
            const { saved, serialized } = await recordTempoMacro(kind);
            expect(saved.actions[1]?.type).toBe(
                kind === 'base' || kind === 'targeted' ? 'restoreTempoEdit' : 'restoreTempoMapEdit'
            );
            mutateCrdtDoc<{ tracks: TrackStoreState }>({
                id: 'root',
                changeFn: (document) => {
                    document.tracks.tracks[0]!.clips[0]!.loopLength = 4;
                },
            });
            projectCrdtToStores({ resetProjections: true });
            if (kind === 'targeted') {
                const transport = transportStore.value;
                if (!transport) {
                    throw new Error('Expected diagnostic transport');
                }
                transportStore.set({ ...transport, playheadPosition: 20 });
            }
            if (kind === 'collision') {
                await executeAppAction({
                    type: 'editTempoMap',
                    payload: {
                        edit: {
                            type: 'replace',
                            changes: [
                                { beat: 4, tempo: 60, curve: 'instant' },
                                { beat: 12, tempo: 150, curve: 'instant' },
                            ],
                        },
                    },
                });
            }
            await settleMirror();
            for (let playback = 0; playback < 2; playback += 1) {
                const before = tempoProduct();
                const pastLength = undoStore.value?.past.length ?? 0;
                await executeAppAction({ type: 'playMacro', payload: { macroId: saved.id } });
                const after = tempoProduct();
                expect(after.tempo).toBe(120);
                expect(after.map?.changes.map(({ beat, tempo, curve }) => ({ beat, tempo, curve }))).toEqual(
                    rows.map(({ beat, tempo, curve }, index) => ({
                        beat,
                        curve,
                        tempo:
                            index === 0 && (kind === 'remove' || kind === 'replace' || kind === 'collision')
                                ? 75
                                : tempo,
                    }))
                );
                if (kind === 'remove' || kind === 'replace' || kind === 'collision') {
                    expect(after.map?.changes[0]?.id).not.toBe('original-row');
                }
                expect(readClip().loopLength).toBe(4);
                expect(readClip().audioUnwrappedOffsetSeconds).toBe(0);
                expect(JSON.stringify(macroStore.value?.macros[0])).toBe(serialized);
                await roundTripMacroHistory(before, after, pastLength);
            }
        }
    );

    it.each(['remove', 'replace'] as const)(
        'retains a genuinely created tempo alias after inverse %s and a later reference',
        async (operation) => {
            seed(8, 'audio');
            transportStore.set({ ...defaultTransportState, tempo: 120 });
            tempoMapStore.set({ changes: [] });
            await settleMirror();
            await executeAppAction({ type: 'startMacroRecording' });
            await executeAppAction({ type: 'editTempoMap', payload: { edit: { type: 'add', beat: 4, tempo: 90 } } });
            const created = tempoMapStore.value?.changes.find((row) => row.beat === 4);
            if (!created) {
                throw new Error('Expected actual recorded tempo row');
            }
            let edit: Extract<AppAction, { type: 'editTempoMap' }>['payload']['edit'] = {
                type: 'remove',
                id: created.id,
            };
            if (operation === 'replace') {
                edit = { type: 'replace', changes: [{ beat: 6, tempo: 100, curve: 'instant' }] };
            }
            await executeAppAction({ type: 'editTempoMap', payload: { edit } });
            await settleMirror();
            const entryId = actionHistoryStore.value?.entries.at(-1)?.id;
            if (!entryId) {
                throw new Error('Expected actual row edit history');
            }
            await expect(revertAction(entryId)).resolves.toEqual({ status: 'executed' });
            await executeAppAction({
                type: 'editTempoMap',
                payload: { edit: { type: 'update', id: created.id, tempo: 75 } },
            });
            await executeAppAction({ type: 'stopMacroRecording', payload: { name: 'Create restore and edit row' } });
            const recorded = macroStore.value?.macros[0];
            if (!recorded) {
                throw new Error('Expected saved row alias macro');
            }
            expect(recorded.actions).toHaveLength(4);
            const serialized = JSON.stringify(recorded);
            const saved: typeof recorded = JSON.parse(serialized);
            macroStore.set({ macros: [saved], recording: false, currentRecording: [] });
            mutateCrdtDoc<{ tracks: TrackStoreState }>({
                id: 'root',
                changeFn: (document) => {
                    document.tracks.tracks[0]!.clips[0]!.loopLength = 4;
                },
            });
            projectCrdtToStores({ resetProjections: true });
            for (let playback = 0; playback < 2; playback += 1) {
                await executeAppAction({ type: 'editTempoMap', payload: { edit: { type: 'replace', changes: [] } } });
                await settleMirror();
                const before = tempoProduct();
                const pastLength = undoStore.value?.past.length ?? 0;
                await executeAppAction({ type: 'playMacro', payload: { macroId: saved.id } });
                const after = tempoProduct();
                expect(after.map?.changes).toEqual([
                    { id: expect.any(String), beat: 0, tempo: 120, curve: 'instant' },
                    { id: expect.any(String), beat: 4, tempo: 75, curve: 'instant' },
                ]);
                expect(after.map?.changes.find((row) => row.beat === 4)?.id).not.toBe(created.id);
                expect(JSON.stringify(macroStore.value?.macros[0])).toBe(serialized);
                await roundTripMacroHistory(before, after, pastLength);
            }
        }
    );

    it('keeps aliased capability reversions coherent when both original entries replay with peers and reload', async () => {
        // Use a wrapping trim (loopLength 4, trim 0 -> 5 shifts rows by -4) since fresh slips no longer lift rows (#9136).
        seed(4);
        const initial = readRows();
        await executeAppAction(trim(5));
        const originalEntry = undoStore.value?.past.at(-1);
        const id = actionHistoryStore.value?.entries.at(-1)?.id;
        if (!id || originalEntry?.kind !== 'action') {
            throw new Error('Expected a recorded action capability');
        }
        expect(getActionReplayStatus(id)).toEqual({ status: 'ready' });
        await expect(revertAction(id)).resolves.toEqual({ status: 'executed' });
        expect(getActionReplayStatus(id)).toEqual({ status: 'unavailable' });
        expect(actionHistoryStore.value?.entries.find((entry) => entry.id === id)?.reverted).toBe(true);
        const reversion = undoStore.value?.past.at(-1);
        if (reversion?.kind !== 'action') {
            throw new Error('Expected an undoable reversion');
        }
        expect(reversion.action).toBe(originalEntry.inverseAction);
        expect(readRows()).toEqual(initial);
        await undo();
        await undo();
        expect(readRows()).toEqual(initial);
        peerRows((state) => {
            state.notesByClipId[CLIP_ID]!.push({ id: 'peer', startBeat: 0.2, pitch: 64, duration: 0.5, velocity: 80 });
        });
        const peer = readRows();
        await redo();
        const beforeCounter = readRows();
        expect(beforeCounter?.notesByClipId[CLIP_ID]?.[1]?.startBeat).toBe(0.2 - 4);
        await redo();
        // This row did not exist when this counteraction captured its inverse.
        // It receives the current semantic translation, not another entry's capture.
        const afterCounter = structuredClone(peer)!;
        afterCounter.notesByClipId[CLIP_ID]![1]!.startBeat = 0.2 - 4 + 4;
        expect(readRows()).toEqual(afterCounter);
        expect(undoStore.value?.past).toHaveLength(2);
        expect(actionHistoryStore.value?.entries.find((entry) => entry.id === id)?.reverted).toBe(true);
        await saveAndReload();
        expect(getActionReplayStatus(id)).toEqual({ status: 'unavailable' });
        for (let cycle = 0; cycle < 2; cycle += 1) {
            await undo();
            expect(readRows()).toEqual(beforeCounter);
            await undo();
            expect(readRows()).toEqual(peer);
            await saveAndReload();
            await redo();
            expect(readRows()).toEqual(beforeCounter);
            await redo();
            expect(readRows()).toEqual(afterCounter);
            await saveAndReload();
        }
    });

    it('aborts a partial owner write and retains actual history captures when the clip setter throws', async () => {
        // Use a wrapping trim (loopLength 4, trim 0 -> 5 shifts rows by -4) since fresh slips no longer lift rows (#9136).
        seed(4);
        await executeAppAction(trim(5));
        await settleMirror();
        const before = snapshot();
        let partialMidi: ReturnType<typeof readRows> | undefined;
        const setter = vi.spyOn(trackStore, 'set').mockImplementationOnce(() => {
            partialMidi = structuredClone(midiStore.value);
            throw new Error('injected clip setter failure after MIDI preparation applied');
        });
        try {
            await expect(undo()).rejects.toThrow('injected clip setter failure');
        } finally {
            setter.mockRestore();
        }
        expect(partialMidi).toBeDefined();
        expect(partialMidi).not.toEqual(before.midi);
        await settleMirror();
        expect(snapshot()).toEqual(before);
        await undo();
        await redo();
        expect(readRows()).toEqual(before.midi);
    });
});
