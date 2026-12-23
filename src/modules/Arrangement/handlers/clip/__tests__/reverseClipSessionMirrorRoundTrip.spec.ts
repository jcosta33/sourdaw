import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { initAudioBufferCacheAccess } from '#/app/initAudioBufferCacheAccess';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { cacheAudioBuffer, getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    isExecutableAppActionType,
    reconcileSessionUndoForProject,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    captureDurableDocumentWitness,
    captureProjectRootIdentity,
    createCrdtDoc,
    getCrdtDoc,
    getDrumPreviewBranchHandlers,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { type KneadPitchBlobSnapshot, type PitchContourSnapshot } from '#/modules/Knead/events';
import { defaultKneadState, kneadStore, type KneadClipState } from '#/modules/Knead/stores';
import { kneadClipOperations } from '#/modules/Knead/useCases';
import { getChordTrackHandlers, getMidiGrooveHandlers, getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { arrangementStore, defaultArrangementId } from '#/modules/Project/stores';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';
import { isRecord } from '#/utils/structuralEquality';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Clip } from '../../../models/Track';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { readUndoHistoryAudioBufferIds } from '../../../useCases/readUndoHistoryAudioBufferIds';
import { updateKneadClipAudio } from '../../../useCases/updateKneadClipAudio';
import { updateKneadClipState } from '../../../useCases/updateKneadClipState';

const UNDO_SESSION_KEY = 'sourdaw-undo-session';
const SAMPLE_RATE = 48_000;
const FRAMES = 96_000;

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

let stopProjectionBridge: () => void = () => undefined;

function createFakeBuffer(frames = FRAMES, marker = 1): AudioBuffer {
    const channel = Float32Array.from({ length: frames }, (_, index) => (index === 0 ? marker : index / frames));
    return {
        length: frames,
        sampleRate: SAMPLE_RATE,
        numberOfChannels: 1,
        duration: frames / SAMPLE_RATE,
        getChannelData: () => channel,
        copyFromChannel: (destination, _channelNumber, bufferOffset = 0) => {
            destination.set(channel.subarray(bufferOffset, bufferOffset + destination.length));
        },
        copyToChannel: (source, _channelNumber, bufferOffset = 0) => {
            channel.set(source, bufferOffset);
        },
    };
}

function readClip(clipId: string): Clip | undefined {
    return trackStore.value?.tracks.flatMap((track) => track.clips).find((clip) => clip.id === clipId);
}

function flushPersistence(): Promise<void> {
    return new Promise((resolve) => queueMicrotask(resolve));
}

function parseSavedSession(): Record<string, unknown> {
    const raw = sessionStorage.getItem(UNDO_SESSION_KEY);
    if (raw === null) {
        throw new Error('Expected saved undo session mirror');
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
        throw new Error('Expected saved undo session mirror to be an object');
    }
    return parsed;
}

function mutateSavedSession(mutate: (saved: Record<string, unknown>) => void): void {
    const saved = parseSavedSession();
    mutate(saved);
    sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(saved));
}

function savedHeadEntry(saved: Record<string, unknown>, stack: 'past' | 'future' = 'past'): Record<string, unknown> {
    const entries = saved[stack];
    if (!Array.isArray(entries) || entries.length === 0 || !isRecord(entries[0])) {
        throw new Error(`Expected non-empty saved ${stack} stack`);
    }
    return entries[0];
}

function savedLegPayload(entry: Record<string, unknown>, leg: 'inverseAction' | 'redoAction'): Record<string, unknown> {
    const action = entry[leg];
    if (!isRecord(action) || !isRecord(action.payload)) {
        throw new Error(`Expected ${leg}.payload record`);
    }
    return action.payload;
}

function hydrateFresh(deferSessionRestore = false): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers(
        [
            getArrangementHandlers(),
            getAudioRenderingHandlers(),
            getAutomationHandlers(),
            getDrumPreviewBranchHandlers({ canMutateBranchMetadata: () => true }),
            getChordTrackHandlers(),
            getMidiNoteTransformHandlers(),
            getMidiGrooveHandlers(),
            getProjectHandlers(),
            getTransportHandlers(),
            getYeastHandlers(),
        ],
        { deferSessionRestore }
    );
}

function reloadSavedProject(): void {
    flushAutomergeStorageWrites();
    const current = getCrdtDoc('root');
    if (!current) {
        throw new Error('Expected CRDT root document');
    }
    const loaded = Automerge.load(Automerge.save(current));
    expect(Automerge.getHeads(loaded)).toEqual(Automerge.getHeads(current));
    replaceCrdtDocInLineage({ id: 'root', doc: loaded });
    projectCrdtToStores({ resetProjections: true });
    hydrateFresh();
}

function seedClip(clip: Clip): void {
    trackStore.set({
        tracks: [
            TrackDummy.create({ id: 'master', name: 'Master', kind: 'master' }),
            TrackDummy.create({ id: 'audio-1', name: 'Audio 1', kind: 'audio', clips: [clip] }),
        ],
        selectedTrackId: 'audio-1',
        ghostClips: [],
    });
    flushAutomergeStorageWrites();
    projectCrdtToStores();
}

function sampleContour(): PitchContourSnapshot {
    return {
        points: [{ time_ms: 0, frequency_hz: 220, confidence: 0.9, voiced: true }],
        sample_rate: SAMPLE_RATE,
        hop_size: 256,
    };
}

function sampleBlob(): KneadPitchBlobSnapshot {
    return {
        id: 'blob-1',
        startTime: 0.1,
        endTime: 0.5,
        pitchCenterCents: 6300,
        originalPitchCenterCents: 6000,
        pitchCurveCents: [0, 5, -3],
        voicedConfidence: 0.9,
        driftPercent: 5,
        vibratoDepthPercent: 0,
        vibratoRateHz: 0,
        formantShiftCents: 0,
        gainDb: 0,
        muted: false,
    };
}

function canonicalAudioClip(): Clip {
    return baseAudioClip({
        startBeat: 4,
        endBeat: 6,
        audioOffsetSeconds: 0.25,
        audioUnwrappedOffsetSeconds: 0.5,
        audioLoopStartSeconds: 0.1,
        audioLoopPassEntrySeconds: 0.2,
        audioLoopPassOriginBeat: 2,
        loopOriginBeat: 2,
    });
}

function seedKneadAnalysis(clipId: string): void {
    const clipState: KneadClipState = {
        clipId,
        blobs: [sampleBlob()],
        retuneSpeedMs: 25,
        toleranceCents: 25,
        toleranceTimeMs: 30,
        humanizePercent: 40,
        formantPreserve: true,
    };
    kneadStore.set({
        ...defaultKneadState,
        clips: { [clipId]: clipState },
        contours: { [clipId]: sampleContour() },
    });
}

function baseAudioClip(overrides: Partial<Clip> = {}): Clip {
    const clip = ClipDummy.create({
        id: 'verse',
        trackId: 'audio-1',
        name: 'Verse',
        type: 'audio',
        audioBufferId: 'source-buf',
        startBeat: 4,
        endBeat: 6,
        fadeInBeats: 0.25,
        fadeOutBeats: 0.75,
        ...overrides,
    });
    if (!Object.hasOwn(overrides, 'audioOffsetBeats')) {
        delete clip.audioOffsetBeats;
    }
    return clip;
}

async function reverseAndWaitForMirror(clipId: string, reversedBufferId = 'reversed-buf'): Promise<void> {
    await executeAppAction({ type: 'reverseClip', payload: { clipId, reversedBufferId } });
    await flushPersistence();
}

describe('reverseClip session mirror round-trip', () => {
    beforeEach(() => {
        Container.clear();
        sessionStorage.clear();
        vi.stubGlobal('navigator', {
            ...navigator,
            locks: {
                request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()),
            },
        });
        vi.stubGlobal('AudioBuffer', function (options?: { length?: number }) {
            return createFakeBuffer(options?.length, 2);
        });
        configureAutomergeStoragePort(null);
        arrangementStore.set({
            arrangements: [
                {
                    id: defaultArrangementId,
                    name: 'Arrangement 1',
                    tracks: { tracks: [], selectedTrackId: null },
                    automation: { lanes: [] },
                    midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                },
            ],
            activeArrangementId: defaultArrangementId,
        });
        resetCrdtProjectAuthority('reverse clip mirror round-trip');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        registerProjectSlotProjections();
        initAudioBufferCacheAccess();
        kneadClipOperations.configure({
            updateAudio: updateKneadClipAudio,
            updateState: updateKneadClipState,
            captureRootIdentity: captureProjectRootIdentity,
        });
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        setNotificationEventBus(createEventBus<NotificationEvents>());
        kneadStore.set({ ...defaultKneadState, clips: {}, contours: {} });
        clearUndoHistory();
        resetActionReplayAuthority();
        hydrateFresh();
        stopProjectionBridge = setupProjectionBridge();
        audioBufferCache.clear();
        cacheAudioBuffer({ buffer: createFakeBuffer(FRAMES, 1), bufferId: 'source-buf' });
    });

    afterEach(() => {
        stopProjectionBridge();
        stopProjectionBridge = () => undefined;
        vi.unstubAllGlobals();
        sessionStorage.clear();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        kneadStore.set({ ...defaultKneadState, clips: {}, contours: {} });
        audioBufferCache.clear();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        Container.clear();
    });

    it('keeps reverseClip and restoreReversedClip out of executable command discovery', () => {
        expect(isExecutableAppActionType('reverseClip')).toBe(false);
        expect(isExecutableAppActionType('restoreReversedClip')).toBe(false);
    });

    it.each([
        ['absent', undefined],
        ['zero', 0],
        ['nonzero', 1.25],
    ] as const)(
        'preserves exact %s audioOffsetBeats across save/reopen and repeated undo/redo',
        async (_label, initialOffset) => {
            const clip = baseAudioClip(initialOffset === undefined ? {} : { audioOffsetBeats: initialOffset });
            seedClip(clip);
            await reverseAndWaitForMirror('verse');
            const reversedOffset = readClip('verse')?.audioOffsetBeats;

            reloadSavedProject();

            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expect((await undo()).headConsumed).toBe(true);
            const undone = readClip('verse')!;
            expect(Object.hasOwn(undone, 'audioOffsetBeats')).toBe(initialOffset !== undefined);
            expect(undone.audioOffsetBeats).toBe(initialOffset);

            await redo();
            expect(readClip('verse')?.audioOffsetBeats).toBe(reversedOffset);

            expect((await undo()).headConsumed).toBe(true);
            const undoneAgain = readClip('verse')!;
            expect(Object.hasOwn(undoneAgain, 'audioOffsetBeats')).toBe(initialOffset !== undefined);
            expect(undoneAgain.audioOffsetBeats).toBe(initialOffset);
        }
    );

    it('preserves canonical audioSource provenance fields and loopOriginBeat across save/reopen and repeated undo/redo', async () => {
        seedClip(canonicalAudioClip());
        const original = structuredClone(readClip('verse')!);

        await reverseAndWaitForMirror('verse');
        const reversed = structuredClone(readClip('verse')!);
        expect(reversed.loopOriginBeat).toBe(4);
        expect(reversed.audioLoopPassOriginBeat).toBe(4);
        expect(reversed.audioUnwrappedOffsetSeconds).toBe(reversed.audioOffsetSeconds);
        expect(reversed.audioLoopStartSeconds).toBe(reversed.audioOffsetSeconds);
        expect(reversed.audioLoopPassEntrySeconds).toBe(reversed.audioOffsetSeconds);

        reloadSavedProject();

        expect((await undo()).headConsumed).toBe(true);
        expect(readClip('verse')).toMatchObject({
            audioOffsetSeconds: original.audioOffsetSeconds,
            audioUnwrappedOffsetSeconds: original.audioUnwrappedOffsetSeconds,
            audioLoopStartSeconds: original.audioLoopStartSeconds,
            audioLoopPassEntrySeconds: original.audioLoopPassEntrySeconds,
            audioLoopPassOriginBeat: original.audioLoopPassOriginBeat,
            loopOriginBeat: original.loopOriginBeat,
        });

        await redo();
        expect(readClip('verse')).toMatchObject({
            audioOffsetSeconds: reversed.audioOffsetSeconds,
            audioUnwrappedOffsetSeconds: reversed.audioUnwrappedOffsetSeconds,
            audioLoopStartSeconds: reversed.audioLoopStartSeconds,
            audioLoopPassEntrySeconds: reversed.audioLoopPassEntrySeconds,
            audioLoopPassOriginBeat: reversed.audioLoopPassOriginBeat,
            loopOriginBeat: reversed.loopOriginBeat,
        });
    });

    it('restores undo-only pitch analysis blobs and contour across save/reopen and repeated undo/redo', async () => {
        seedClip(baseAudioClip());
        seedKneadAnalysis('verse');
        const originalBlobs = structuredClone(kneadStore.value?.clips.verse?.blobs);
        const originalContour = structuredClone(kneadStore.value?.contours.verse);

        await reverseAndWaitForMirror('verse');
        expect(kneadStore.value?.clips.verse?.blobs).toEqual([]);
        expect(kneadStore.value?.contours.verse).toBeUndefined();

        reloadSavedProject();

        expect((await undo()).headConsumed).toBe(true);
        expect(kneadStore.value?.clips.verse?.blobs).toEqual(originalBlobs);
        expect(kneadStore.value?.contours.verse).toEqual(originalContour);

        await redo();
        expect(kneadStore.value?.clips.verse?.blobs).toEqual([]);
        expect(kneadStore.value?.contours.verse).toBeUndefined();

        expect((await undo()).headConsumed).toBe(true);
        expect(kneadStore.value?.clips.verse?.blobs).toEqual(originalBlobs);
        expect(kneadStore.value?.contours.verse).toEqual(originalContour);
    });

    it('retains both source and reversed buffer ids across future-side reload and redo', async () => {
        seedClip(baseAudioClip());
        await reverseAndWaitForMirror('verse', 'reversed-buf');
        expect(getCachedAudioBuffer({ bufferId: 'reversed-buf' })).not.toBeNull();

        expect((await undo()).headConsumed).toBe(true);
        await flushPersistence();
        expect(undoHistoryStore.value?.future).toHaveLength(1);

        reloadSavedProject();

        expect(undoHistoryStore.value?.future).toHaveLength(1);
        expect(readUndoHistoryAudioBufferIds()).toContain('source-buf');
        expect(readUndoHistoryAudioBufferIds()).toContain('reversed-buf');

        await redo();
        expect(readClip('verse')?.audioBufferId).toBe('reversed-buf');
        expect(readUndoHistoryAudioBufferIds()).toContain('source-buf');
        expect(readUndoHistoryAudioBufferIds()).toContain('reversed-buf');
    });

    it('refuses hydrated undo with zero writes after source replacement', async () => {
        seedClip(baseAudioClip());
        await reverseAndWaitForMirror('verse', 'reversed-buf');
        reloadSavedProject();

        const replaced = { ...readClip('verse')!, audioBufferId: 'newer-edit-buf' };
        seedClip(replaced);
        const beforeCrdt = Automerge.save(getCrdtDoc('root')!);
        const beforeClip = structuredClone(readClip('verse'));
        const beforeKnead = structuredClone(kneadStore.value);

        expect((await undo()).headConsumed).toBe(false);
        expect(Automerge.save(getCrdtDoc('root')!)).toEqual(beforeCrdt);
        expect(readClip('verse')).toEqual(beforeClip);
        expect(kneadStore.value).toEqual(beforeKnead);
    });

    it('does not hydrate a saved reverse mirror onto an unrelated CRDT root', async () => {
        seedClip(baseAudioClip());
        reconcileSessionUndoForProject({ projectId: 'project-a', captureWitness: captureDurableDocumentWitness });
        await reverseAndWaitForMirror('verse', 'reversed-buf');
        const savedMirror = sessionStorage.getItem(UNDO_SESSION_KEY);
        expect(savedMirror).not.toBeNull();

        resetCrdtProjectAuthority('unrelated project root');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        seedClip(baseAudioClip({ id: 'other-clip', audioBufferId: 'other-buf' }));
        hydrateFresh(true);
        reconcileSessionUndoForProject({ projectId: 'project-b', captureWitness: captureDurableDocumentWitness });

        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(undoHistoryStore.value?.future).toHaveLength(0);
    });

    it.each([
        ['legacy omitted audioOffsetBeats', undefined],
        ['legacy numeric zero audioOffsetBeats', 0],
        ['legacy numeric nonzero audioOffsetBeats', 1.25],
    ] as const)('admits and replays %s from a saved session entry', async (_name, legacyOffset) => {
        seedClip(baseAudioClip(legacyOffset === undefined ? {} : { audioOffsetBeats: legacyOffset }));
        await reverseAndWaitForMirror('verse', 'reversed-buf');
        const reversedOffset = readClip('verse')?.audioOffsetBeats;
        mutateSavedSession((saved) => {
            const entry = savedHeadEntry(saved);
            const inv = savedLegPayload(entry, 'inverseAction');
            const red = savedLegPayload(entry, 'redoAction');
            delete inv.audioOffsetBeatsCapture;
            delete red.audioOffsetBeatsCapture;
            if (legacyOffset !== undefined) {
                inv.audioOffsetBeats = legacyOffset;
                red.audioOffsetBeats = 0.5;
            }
        });

        reloadSavedProject();

        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect((await undo()).headConsumed).toBe(true);
        expect(readClip('verse')?.audioOffsetBeats).toBe(legacyOffset === undefined ? reversedOffset : legacyOffset);
        await redo();
        expect(readClip('verse')?.audioOffsetBeats).toBe(legacyOffset === undefined ? reversedOffset : 0.5);
    });

    it.each([
        [
            'one-sided audioOffsetBeatsCapture',
            (inv: Record<string, unknown>, red: Record<string, unknown>) => {
                delete red.audioOffsetBeatsCapture;
                expect(inv.audioOffsetBeatsCapture).toBeDefined();
            },
        ],
        [
            'redo audioOffsetBeatsCapture present: false',
            (_inv: Record<string, unknown>, red: Record<string, unknown>) => {
                red.audioOffsetBeatsCapture = { present: false };
            },
        ],
        [
            'mixed audioOffsetBeatsCapture and legacy audioOffsetBeats',
            (inv: Record<string, unknown>) => {
                inv.audioOffsetBeats = 1;
            },
        ],
        [
            'one-sided audioSource',
            (_inv: Record<string, unknown>, red: Record<string, unknown>) => {
                delete red.audioSource;
            },
        ],
        [
            'audioSource provenance key presence mismatch',
            (_inv: Record<string, unknown>, red: Record<string, unknown>) => {
                if (isRecord(red.audioSource)) {
                    delete red.audioSource.audioLoopStartSeconds;
                }
            },
        ],
        [
            'redo audioSource restamp mismatch',
            (_inv: Record<string, unknown>, red: Record<string, unknown>) => {
                if (isRecord(red.audioSource)) {
                    red.audioSource.audioLoopStartSeconds = 999;
                }
            },
        ],
        [
            'one-sided loopOriginBeat',
            (_inv: Record<string, unknown>, red: Record<string, unknown>) => {
                delete red.loopOriginBeat;
            },
        ],
        [
            'forged redo blobs',
            (_inv: Record<string, unknown>, red: Record<string, unknown>) => {
                red.blobs = [sampleBlob()];
            },
        ],
        [
            'forged redo contour',
            (_inv: Record<string, unknown>, red: Record<string, unknown>) => {
                red.contour = sampleContour();
            },
        ],
    ] as const)('drops a forged saved entry with %s before any write', async (_name, mutate) => {
        seedClip(canonicalAudioClip());
        seedKneadAnalysis('verse');
        await reverseAndWaitForMirror('verse', 'reversed-buf');
        mutateSavedSession((saved) => {
            const entry = savedHeadEntry(saved);
            mutate(savedLegPayload(entry, 'inverseAction'), savedLegPayload(entry, 'redoAction'));
        });

        const beforeCrdt = Automerge.save(getCrdtDoc('root')!);
        const beforeClip = structuredClone(readClip('verse'));
        const beforeKnead = structuredClone(kneadStore.value);

        reloadSavedProject();

        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(undoHistoryStore.value?.future).toHaveLength(0);
        expect((await undo()).headConsumed).toBe(false);
        expect(Automerge.save(getCrdtDoc('root')!)).toEqual(beforeCrdt);
        expect(readClip('verse')).toEqual(beforeClip);
        expect(kneadStore.value).toEqual(beforeKnead);
    });
});
