import { IDBTransaction as FakeIDBTransaction } from 'fake-indexeddb';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCommittedLoopSlotsPort } from '#/app/__tests__/fillCommittedLoopSlotsPort';
import { withProjectAudioStorageLock } from '#/infra/storage/withProjectAudioStorageLock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import {
    installTransactionalIndexedDb,
    type TransactionalIndexedDbInstallation,
} from '#/infra/testing/installTransactionalIndexedDb';
import { takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import {
    cacheAudioBuffer,
    clearRuntimeCachedAudioBuffers,
    configureDurableAudioBufferOwnership,
    garbageCollectCachedAudioBuffersByAge,
    prepareCachedAudioBuffersFromIdb,
} from '#/modules/AudioEngine/useCases';
import {
    clearHandlerRegistry,
    macroStore,
    registerHandlerMap,
    undoHistoryStore,
    type UndoHistoryStoreState,
} from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    pushUndoEntry,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    revertAction,
    revertActionGroup,
    setActionHistoryMetadataPort,
    syncActionReplayMetadata,
    undo,
} from '#/modules/Command/useCases';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import {
    clearActionHistory as clearCrdtActionHistory,
    createCrdtDoc,
    markActionHistoryEntryReverted,
    recordActionHistoryEntries,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    subscribeToPublishedActionHistory,
} from '#/modules/CrdtDocument/useCases';
import {
    defaultMissingMediaStoreState,
    defaultProjectStoreState,
    missingMediaStore,
    projectStore,
} from '#/modules/Project/stores';
import { collectTrackStateAudioBufferIds } from '#/modules/Project/useCases';
import { committedLoopStationStore, loopStationStore } from '#/modules/SessionLauncher/stores';
import { resetLoopStationForProject, stopAllSlots, triggerSlot } from '#/modules/SessionLauncher/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { getProductionCommandHandlerMaps } from '../getProductionCommandHandlerMaps';
import { initAudioBufferCacheAccess } from '../initAudioBufferCacheAccess';
import { registerProjectSlotProjections } from '../registerProjectSlotProjections';

fillCommittedLoopSlotsPort();

beforeEach(() => {
    fillCommandRegisteredPorts();
});

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

type TrackedAudioBufferHold = {
    release: ReturnType<typeof vi.fn>;
};

type OverdubAudioContext = {
    readonly sampleRate: number;
    readonly baseLatency: number;
    readonly outputLatency: number;
    readonly createBuffer: (numberOfChannels: number, length: number, sampleRate: number) => AudioBuffer;
};

const loopAudioEngine = vi.hoisted(() => ({
    playLoopStationBuffer: vi.fn(),
    startLoopStationCapture: vi.fn(),
    audioContext: null as OverdubAudioContext | null,
    compensationDelay: null as number | null,
    cacheHolds: [] as TrackedAudioBufferHold[],
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        getAudioContext: vi.fn(() => loopAudioEngine.audioContext ?? actual.getAudioContext()),
        getCompensationDelay: vi.fn(
            (...args: Parameters<typeof actual.getCompensationDelay>) =>
                loopAudioEngine.compensationDelay ?? actual.getCompensationDelay(...args)
        ),
        getTrackStrip: vi.fn(() => ({})),
        playLoopStationBuffer: loopAudioEngine.playLoopStationBuffer,
        projectTrackToLiveStrip: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
        startLoopStationCapture: loopAudioEngine.startLoopStationCapture,
        openCachedAudioBufferHold: () => {
            const hold = actual.openCachedAudioBufferHold();
            const tracked = {
                retain: vi.fn((id: string) => hold.retain(id)),
                release: vi.fn(() => hold.release()),
            };
            loopAudioEngine.cacheHolds.push(tracked);
            return tracked;
        },
    };
});

type UndoHistoryEntry = UndoHistoryStoreState['past'][number];

/** The runtime cache's LRU cap; one more unrelated write than this evicts anything unprotected. */
const CACHE_CAPACITY = 64;
const TRACK_ID = 'track-1';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

/** Rehydration builds its buffer with the `AudioBuffer` constructor, as Chromium does. */
class TestAudioBuffer {
    readonly duration: number;
    readonly length: number;
    readonly numberOfChannels: number;
    readonly sampleRate: number;
    private readonly channels: Float32Array<ArrayBuffer>[];

    constructor({ length, numberOfChannels = 1, sampleRate }: AudioBufferOptions) {
        this.channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
        this.duration = length / sampleRate;
        this.length = length;
        this.numberOfChannels = numberOfChannels;
        this.sampleRate = sampleRate;
    }

    copyFromChannel(destination: Float32Array<ArrayBuffer>, channelNumber: number): void {
        destination.set(this.channels[channelNumber]!.subarray(0, destination.length));
    }

    copyToChannel(source: Float32Array<ArrayBuffer>, channelNumber: number): void {
        this.channels[channelNumber]!.set(source);
    }

    getChannelData(channelNumber: number): Float32Array<ArrayBuffer> {
        return this.channels[channelNumber]!;
    }
}

function createAudioBuffer(sample = 0): AudioBuffer {
    const buffer = new TestAudioBuffer({ length: 1, numberOfChannels: 1, sampleRate: 48_000 });
    buffer.getChannelData(0)[0] = sample;
    return buffer;
}

function createLoopPlayback() {
    return {
        startFrame: 0,
        sampleRate: 48_000,
        ready: Promise.resolve(),
        isSounding: () => true,
        replaceBuffer: vi.fn(),
        prepareBufferReplacement: vi.fn(),
        openOverdubPreview: vi.fn(),
        stop: vi.fn(),
    };
}

function createOverdubAudioContext(): OverdubAudioContext {
    return {
        sampleRate: 48_000,
        baseLatency: 0,
        outputLatency: 0,
        createBuffer: (numberOfChannels, length, sampleRate) =>
            new TestAudioBuffer({ length, numberOfChannels, sampleRate }),
    };
}

function createOverdubCapture() {
    const firstFrame = Promise.withResolvers<{ sampleZeroContextFrame: number; sampleRate: number }>();
    const terminal = Promise.withResolvers<{
        kind: 'completed';
        buffer: AudioBuffer;
        inputLatencySeconds: number;
        correctedQuanta: number;
        sampleZeroContextFrame: number;
        sampleRate: number;
    }>();
    return {
        firstFrame,
        terminal,
        handle: {
            firstFrame: firstFrame.promise,
            terminal: terminal.promise,
            stop: vi.fn(),
            dispose: vi.fn(),
        },
    };
}

/** Imports, bounces and factory browsing: unrelated buffers nothing references. */
function fillCacheWithUnrelatedBuffers(prefix: string): void {
    for (let index = 0; index <= CACHE_CAPACITY; index++) {
        cacheAudioBuffer({ buffer: createAudioBuffer(), bufferId: `${prefix}-${index}` });
    }
}

function liveBufferIds(): (string | undefined)[] {
    return trackStore.value?.tracks.flatMap((track) => track.clips.map((clip) => clip.audioBufferId)) ?? [];
}

function residentSample(bufferId: string): number | undefined {
    return audioBufferCache.get(bufferId)?.getChannelData(0)[0];
}

async function addRecordedClip(bufferId: string, sample = 0.5, clipId = 'take-clip'): Promise<void> {
    cacheAudioBuffer({ buffer: createAudioBuffer(sample), bufferId });
    await executeAppAction(
        {
            type: 'addClip',
            payload: {
                id: clipId,
                trackId: TRACK_ID,
                startBeat: 0,
                endBeat: 4,
                name: 'Take',
                type: 'audio',
                audioBufferId: bufferId,
            },
        },
        { source: 'manual' }
    );
}

/** A clip on a buffer that was never cached or stored, as a missing import leaves one. */
async function addOfflineClip(clipId: string, bufferId: string, name: string, startBeat: number): Promise<void> {
    await executeAppAction(
        {
            type: 'addClip',
            payload: {
                id: clipId,
                trackId: TRACK_ID,
                startBeat,
                endBeat: startBeat + 4,
                name,
                type: 'audio',
                audioBufferId: bufferId,
            },
        },
        { source: 'manual' }
    );
}

/** A clip on a buffer cached with exactly these samples, one per frame. */
async function addStoredClip(
    clipId: string,
    bufferId: string,
    name: string,
    startBeat: number,
    samples: readonly number[]
): Promise<void> {
    const buffer = new TestAudioBuffer({ length: samples.length, numberOfChannels: 1, sampleRate: 48_000 });
    buffer.getChannelData(0).set(samples);
    cacheAudioBuffer({ buffer, bufferId });
    await addOfflineClip(clipId, bufferId, name, startBeat);
}

function removeClip(clipId = 'take-clip'): Promise<unknown> {
    return executeAppAction({ type: 'removeClip', payload: { clipId } }, { source: 'manual' });
}

/** Every cache write queues a persistence attempt behind the storage lock;
 * this resolves once all of them have run. */
function settleAudioPersistence(): Promise<void> {
    return withProjectAudioStorageLock(() => Promise.resolve());
}

const testAudioContext = {
    createBuffer: (numberOfChannels: number, length: number, sampleRate: number): AudioBuffer =>
        new TestAudioBuffer({ length, numberOfChannels, sampleRate }),
};

/**
 * A page reload as the app goes through it: the runtime cache and every
 * in-memory durability source are gone, storage is kept, and the project load
 * reads back only the buffers the arrangement's clips reference. The undo
 * history survives (the session mirror restores it).
 */
async function simulateReload(): Promise<void> {
    await settleAudioPersistence();
    await clearRuntimeCachedAudioBuffers();
    const prepared = await prepareCachedAudioBuffersFromIdb({
        audioContext: testAudioContext,
        bufferIds: collectTrackStateAudioBufferIds(trackStore.value?.tracks),
    });
    prepared?.publish();
}

/** The session mirror writes and restores only entries the registered production contracts recognise. */
function registerProductionContracts(): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
}

/**
 * A reload that also carries the undo history through the session mirror: the live
 * stacks are emptied and rebuilt from what the mirror persisted, as boot does, after
 * the runtime audio cache is dropped as `simulateReload` does.
 */
async function simulateReloadThroughSessionMirror(): Promise<void> {
    await settleAudioPersistence();
    expect(sessionStorage.getItem('sourdaw-undo-session')).not.toBeNull();
    undoHistoryStore.set({ past: [], future: [] });
    registerProductionContracts();
    await simulateReload();
}

/** Storage loses a record outright (site data cleared, quota eviction). */
async function deleteStoredPcm(bufferId: string): Promise<void> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('sourdaw-audio');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('open failed'));
    });
    try {
        await new Promise<void>((resolve, reject) => {
            const transaction = db.transaction(['buffers', 'bufferMeta'], 'readwrite');
            transaction.objectStore('buffers').delete(bufferId);
            transaction.objectStore('bufferMeta').delete(bufferId);
            transaction.oncomplete = () => resolve();
            transaction.onerror = () => reject(transaction.error ?? new Error('delete failed'));
        });
    } finally {
        db.close();
    }
}

/** Reversing renders into a fresh buffer through an `OfflineAudioContext`. */
class TestOfflineAudioContext {
    createBuffer(numberOfChannels: number, length: number, sampleRate: number): AudioBuffer {
        return testAudioContext.createBuffer(numberOfChannels, length, sampleRate);
    }
}

function createTwoSampleBuffer(first: number, second: number): AudioBuffer {
    const buffer = new TestAudioBuffer({ length: 2, numberOfChannels: 1, sampleRate: 48_000 });
    buffer.getChannelData(0).set([first, second]);
    return buffer;
}

function residentSamples(bufferId: string): number[] | undefined {
    const buffer = audioBufferCache.get(bufferId);
    return buffer ? [...buffer.getChannelData(0)] : undefined;
}

function entryTypes(entries: readonly UndoHistoryEntry[] | undefined): string[] {
    return (entries ?? []).map((entry) => (entry.kind === 'action' ? entry.action.type : ''));
}

function pastEntryTypes(): string[] {
    return entryTypes(undoHistoryStore.value?.past);
}

function futureEntryTypes(): string[] {
    return entryTypes(undoHistoryStore.value?.future);
}

function liveClipIds(): string[] {
    return trackStore.value?.tracks.flatMap((track) => track.clips.map((clip) => clip.id)) ?? [];
}

/**
 * The next read-only read of stored audio fails as a storage that cannot be
 * read does. The test connection installs its own `transaction` on each
 * database, so the failure is injected one level down, at `objectStore`.
 */
function failNextAudioStorageRead(): { mockRestore: () => void } {
    const objectStore = FakeIDBTransaction.prototype.objectStore;
    let failed = false;
    return vi.spyOn(FakeIDBTransaction.prototype, 'objectStore').mockImplementation(function (
        this: InstanceType<typeof FakeIDBTransaction>,
        name: string
    ) {
        if (!failed && this.mode === 'readonly' && name === 'buffers') {
            failed = true;
            throw new DOMException('Storage is unavailable', 'UnknownError');
        }
        return objectStore.call(this, name);
    });
}

/**
 * Until restored, rebuilding a buffer of this many frames from its stored
 * record throws, as Chromium does when a stored blob can no longer be read
 * back. Storage itself stays readable.
 */
function breakStoredAudioOfLength(length: number): { mockRestore: () => void } {
    class UnreadableAudioBuffer extends TestAudioBuffer {
        constructor(options: AudioBufferOptions) {
            if (options.length === length) {
                throw new DOMException('The stored audio cannot be read', 'NotReadableError');
            }
            super(options);
        }
    }
    vi.stubGlobal('AudioBuffer', UnreadableAudioBuffer);
    return { mockRestore: () => vi.stubGlobal('AudioBuffer', TestAudioBuffer) };
}

/** Holds the storage lock so every cache write made meanwhile stays not yet durable. */
function holdAudioPersistence(): { release: () => Promise<void> } {
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
        open = resolve;
    });
    const held = withProjectAudioStorageLock(() => gate);
    return {
        release: async () => {
            open();
            await held;
        },
    };
}

describe('undo history audio buffer residency (#6003)', () => {
    let installation: TransactionalIndexedDbInstallation;

    // One database for the file: the cache keeps its connection for the life
    // of the module, and deleting the database between cases would leave it
    // surrendered to that versionchange for every later case.
    beforeAll(() => {
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        vi.stubGlobal('AudioBuffer', TestAudioBuffer);
        vi.stubGlobal('OfflineAudioContext', TestOfflineAudioContext);
        installation = installTransactionalIndexedDb();
    });

    afterAll(async () => {
        await settleAudioPersistence();
        await installation.dispose();
        vi.unstubAllGlobals();
    });

    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('undo history audio buffer residency');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        trackStore.set({
            tracks: [createTrack({ id: TRACK_ID, name: 'Audio', kind: 'audio', withoutDefaultDevice: true })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        missingMediaStore.set(structuredClone(defaultMissingMediaStoreState));
        loopAudioEngine.playLoopStationBuffer.mockClear();
        loopAudioEngine.startLoopStationCapture.mockReset();
        loopAudioEngine.cacheHolds.length = 0;
        loopAudioEngine.audioContext = null;
        loopAudioEngine.compensationDelay = null;
        initAudioBufferCacheAccess();
    });

    afterEach(async () => {
        // No saved project owns this file's PCM, so the store clear may delete it.
        configureDurableAudioBufferOwnership(() => Promise.resolve([]));
        resetLoopStationForProject();
        committedLoopStationStore.set({ slots: [] });
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        await settleAudioPersistence();
        audioBufferCache.clear();
        await settleAudioPersistence();
    });

    it('lets a stored deleted take go and rehydrates it before undo restores the clip', async () => {
        await addRecordedClip('rec-take', 0.25);
        await removeClip();
        await settleAudioPersistence();

        fillCacheWithUnrelatedBuffers('import');
        expect(audioBufferCache.has('rec-take')).toBe(false);

        await undo();
        expect(liveBufferIds()).toEqual(['rec-take']);
        expect(residentSample('rec-take')).toBe(0.25);
    });

    it('lets a stored undone take go and rehydrates it before redo restores the clip', async () => {
        await addRecordedClip('rec-redo', 0.75);
        await undo();
        await settleAudioPersistence();

        fillCacheWithUnrelatedBuffers('bounce');
        expect(audioBufferCache.has('rec-redo')).toBe(false);

        await redo();
        expect(liveBufferIds()).toEqual(['rec-redo']);
        expect(residentSample('rec-redo')).toBe(0.75);
    });

    it('keeps the stored record of a take only the history names through an age collection', async () => {
        await addRecordedClip('rec-collected', 0.5);
        await removeClip();
        await settleAudioPersistence();
        fillCacheWithUnrelatedBuffers('import');
        expect(audioBufferCache.has('rec-collected')).toBe(false);

        // The collector runs only against a loaded project's ownership census; a
        // negative age makes every unowned record old enough to delete. The store
        // write reaches the CRDT document on the next animation frame, and a
        // document change after the census is read invalidates it and the collector
        // deletes nothing, so land the write before the collector reads the census.
        projectStore.set({ ...defaultProjectStoreState, loading: false });
        flushAutomergeStorageWrites();
        try {
            await expect(garbageCollectCachedAudioBuffersByAge({ maxAgeDays: -1 })).resolves.toBeGreaterThan(0);
        } finally {
            projectStore.set(defaultProjectStoreState);
        }

        await undo();
        expect(residentSample('rec-collected')).toBe(0.5);
    });

    it('bounds the buffers only the history names once they are stored', async () => {
        const takeCount = CACHE_CAPACITY + 8;
        for (let index = 0; index < takeCount; index++) {
            await addRecordedClip(`rec-cycle-${index}`, 0.5, `take-${index}`);
            await removeClip(`take-${index}`);
        }
        await settleAudioPersistence();
        cacheAudioBuffer({ buffer: createAudioBuffer(), bufferId: 'next-import' });

        const resident = Array.from({ length: takeCount }, (_, index) => `rec-cycle-${index}`).filter((id) =>
            audioBufferCache.has(id)
        );
        expect(resident.length).toBeLessThan(CACHE_CAPACITY);
    });

    it('keeps a deleted take resident while its audio is not yet stored', async () => {
        const persistence = holdAudioPersistence();
        try {
            await addRecordedClip('rec-unstored');
            await removeClip();
            fillCacheWithUnrelatedBuffers('import');
            expect(audioBufferCache.has('import-0')).toBe(false);
            expect(audioBufferCache.has('rec-unstored')).toBe(true);
        } finally {
            await persistence.release();
        }
    });

    it('rehydrates the buffer a revert restores after its undo entry has left the history', async () => {
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            recordBatch: recordActionHistoryEntries,
            markReverted: markActionHistoryEntryReverted,
            clear: clearCrdtActionHistory,
        });
        const unsubscribe = subscribeToPublishedActionHistory({
            onHistory: syncActionReplayMetadata,
            onRootReplaced: resetActionReplayAuthority,
        });
        try {
            await addRecordedClip('rec-reverted', 0.625);
            await removeClip();
            await settleAudioPersistence();
            await undo();
            await undo();
            // A new edit discards the redo entries: only the action history can still revert the removal.
            await executeAppAction(
                {
                    type: 'addClip',
                    payload: { trackId: TRACK_ID, startBeat: 8, endBeat: 12, name: 'MIDI', type: 'midi' },
                },
                { source: 'manual' }
            );
            fillCacheWithUnrelatedBuffers('import');
            expect(audioBufferCache.has('rec-reverted')).toBe(false);

            const removal = actionHistoryStore.value?.entries.find((entry) => entry.actionKind === 'removeClip');
            if (!removal) {
                throw new Error('Expected the removal in the action history');
            }
            await expect(revertAction(removal.id)).resolves.toEqual({ status: 'executed' });
            expect(liveBufferIds()).toContain('rec-reverted');
            expect(residentSample('rec-reverted')).toBe(0.625);
        } finally {
            unsubscribe();
            clearCrdtActionHistory();
        }
    });

    it('lets an unstored buffer go once the history that held it is cleared', async () => {
        const persistence = holdAudioPersistence();
        try {
            await addRecordedClip('rec-cleared');
            await removeClip();
            fillCacheWithUnrelatedBuffers('import');
            expect(audioBufferCache.has('rec-cleared')).toBe(true);

            // A project change clears the history: nothing can restore the clip.
            clearUndoHistory();
            fillCacheWithUnrelatedBuffers('library');
            expect(audioBufferCache.has('rec-cleared')).toBe(false);
        } finally {
            await persistence.release();
        }
    });

    it('lets an unstored buffer go once a new edit discards the redo that held it', async () => {
        const persistence = holdAudioPersistence();
        try {
            await addRecordedClip('rec-discarded');
            await undo();
            fillCacheWithUnrelatedBuffers('import');
            expect(audioBufferCache.has('rec-discarded')).toBe(true);

            await executeAppAction(
                {
                    type: 'addClip',
                    payload: { trackId: TRACK_ID, startBeat: 8, endBeat: 12, name: 'MIDI', type: 'midi' },
                },
                { source: 'manual' }
            );
            fillCacheWithUnrelatedBuffers('library');
            expect(audioBufferCache.has('rec-discarded')).toBe(false);
        } finally {
            await persistence.release();
        }
    });

    it('reads a deleted import back from storage when undo restores it after a reload (#8002)', async () => {
        await addRecordedClip('import-reloaded', 0.375);
        await removeClip();
        await simulateReload();
        expect(audioBufferCache.has('import-reloaded')).toBe(false);

        await undo();
        expect(liveBufferIds()).toEqual(['import-reloaded']);
        expect(residentSample('import-reloaded')).toBe(0.375);

        await redo();
        expect(liveBufferIds()).toEqual([]);
        await simulateReload();
        expect(audioBufferCache.has('import-reloaded')).toBe(false);

        await undo();
        expect(liveBufferIds()).toEqual(['import-reloaded']);
        expect(residentSample('import-reloaded')).toBe(0.375);
    });

    it('reads an undone import back from storage when redo restores it after a reload (#8002)', async () => {
        await addRecordedClip('import-redone', 0.875);
        await undo();
        await simulateReload();
        expect(audioBufferCache.has('import-redone')).toBe(false);

        await redo();
        expect(liveBufferIds()).toEqual(['import-redone']);
        expect(residentSample('import-redone')).toBe(0.875);
    });

    it('reads the source audio back from storage when undo restores a reversed clip after a reload (#8002)', async () => {
        cacheAudioBuffer({ buffer: createTwoSampleBuffer(0.125, 0.625), bufferId: 'import-forward' });
        await executeAppAction(
            {
                type: 'addClip',
                payload: {
                    id: 'take-clip',
                    trackId: TRACK_ID,
                    startBeat: 0,
                    endBeat: 4,
                    name: 'Take',
                    type: 'audio',
                    audioBufferId: 'import-forward',
                },
            },
            { source: 'manual' }
        );
        await executeAppAction({ type: 'reverseClip', payload: { clipId: 'take-clip' } }, { source: 'manual' });
        const [reversedId] = liveBufferIds();
        expect(reversedId).not.toBe('import-forward');
        await simulateReload();
        expect(audioBufferCache.has('import-forward')).toBe(false);

        await undo();
        expect(liveBufferIds()).toEqual(['import-forward']);
        expect(residentSamples('import-forward')).toEqual([0.125, 0.625]);
    });

    it('restores a reversed clip onto resident forward audio and redoes onto resident reversed audio after a reload through the session mirror', async () => {
        sessionStorage.removeItem('sourdaw-undo-session');
        registerProductionContracts();
        cacheAudioBuffer({ buffer: createTwoSampleBuffer(0.125, 0.625), bufferId: 'import-forward' });
        await executeAppAction(
            {
                type: 'addClip',
                payload: {
                    id: 'take-clip',
                    trackId: TRACK_ID,
                    startBeat: 0,
                    endBeat: 4,
                    name: 'Take',
                    type: 'audio',
                    audioBufferId: 'import-forward',
                },
            },
            { source: 'manual' }
        );
        await executeAppAction({ type: 'reverseClip', payload: { clipId: 'take-clip' } }, { source: 'manual' });
        const [reversedId] = liveBufferIds();
        expect(reversedId).not.toBe('import-forward');
        expect(residentSamples(reversedId ?? '')).toEqual([0.625, 0.125]);

        await simulateReloadThroughSessionMirror();
        expect(pastEntryTypes()).toEqual(['addClip', 'reverseClip']);
        expect(audioBufferCache.has('import-forward')).toBe(false);

        await undo();
        expect(liveBufferIds()).toEqual(['import-forward']);
        expect(residentSamples('import-forward')).toEqual([0.125, 0.625]);

        await simulateReload();
        expect(audioBufferCache.has(reversedId ?? '')).toBe(false);

        await redo();
        expect(liveBufferIds()).toEqual([reversedId]);
        expect(residentSamples(reversedId ?? '')).toEqual([0.625, 0.125]);
    });

    it('restores a clip whose stored audio is gone after a reload as missing media and keeps undo going (#8002)', async () => {
        await executeAppAction(
            {
                type: 'addClip',
                payload: { id: 'midi-clip', trackId: TRACK_ID, startBeat: 8, endBeat: 12, name: 'MIDI', type: 'midi' },
            },
            { source: 'manual' }
        );
        await addRecordedClip('import-lost', 0.5);
        await removeClip();
        await simulateReload();
        await deleteStoredPcm('import-lost');
        vi.mocked(notifyUser).mockClear();

        await expect(undo()).resolves.toEqual({ headConsumed: true });

        expect(liveClipIds()).toEqual(['midi-clip', 'take-clip']);
        expect(liveBufferIds()).toContain('import-lost');
        expect(audioBufferCache.has('import-lost')).toBe(false);
        expect(pastEntryTypes()).toEqual(['addClip', 'addClip']);
        expect(futureEntryTypes()).toEqual(['removeClip']);
        expect(missingMediaStore.value?.items).toEqual([
            {
                bufferId: 'import-lost',
                clipId: 'take-clip',
                kind: 'clip',
                label: 'Take',
                trackId: TRACK_ID,
                trackName: 'Audio',
            },
        ]);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Take'), 'warning');

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(liveClipIds()).toEqual([]);
        expect(pastEntryTypes()).toEqual([]);
    });

    it('redoes onto a buffer whose stored audio is gone after a reload as missing media (#8002)', async () => {
        await addRecordedClip('import-lost-redo', 0.5);
        await undo();
        await simulateReload();
        await deleteStoredPcm('import-lost-redo');
        vi.mocked(notifyUser).mockClear();

        await redo();

        expect(liveBufferIds()).toEqual(['import-lost-redo']);
        expect(audioBufferCache.has('import-lost-redo')).toBe(false);
        expect(pastEntryTypes()).toEqual(['addClip']);
        expect(futureEntryTypes()).toEqual([]);
        expect(missingMediaStore.value?.items.map((item) => item.bufferId)).toEqual(['import-lost-redo']);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Take'), 'warning');
    });

    it('refuses an undo while storage cannot be read and loads the audio on retry (#8002)', async () => {
        await addRecordedClip('import-unreadable', 0.625);
        await removeClip();
        await simulateReload();
        vi.mocked(notifyUser).mockClear();
        const failedRead = failNextAudioStorageRead();

        try {
            await expect(undo()).resolves.toEqual({ headConsumed: false });
        } finally {
            failedRead.mockRestore();
        }

        expect(liveBufferIds()).toEqual([]);
        expect(pastEntryTypes()).toEqual(['addClip', 'removeClip']);
        expect(futureEntryTypes()).toEqual([]);
        expect(missingMediaStore.value?.items).toEqual([]);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining('could not be read from storage'),
            'warning'
        );

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(liveBufferIds()).toEqual(['import-unreadable']);
        expect(residentSample('import-unreadable')).toBe(0.625);
    });

    it('restores a clip whose stored audio cannot be read back after a reload as missing media and keeps undo going (#8002)', async () => {
        await executeAppAction(
            {
                type: 'addClip',
                payload: { id: 'midi-clip', trackId: TRACK_ID, startBeat: 8, endBeat: 12, name: 'MIDI', type: 'midi' },
            },
            { source: 'manual' }
        );
        await addStoredClip('unreadable-clip', 'import-unreadable-pcm', 'Unreadable', 0, [0.25, 0.5, 0.75]);
        await removeClip('unreadable-clip');
        await simulateReload();
        vi.mocked(notifyUser).mockClear();
        const unreadable = breakStoredAudioOfLength(3);

        try {
            await expect(undo()).resolves.toEqual({ headConsumed: true });

            expect(liveClipIds()).toEqual(['midi-clip', 'unreadable-clip']);
            expect(audioBufferCache.has('import-unreadable-pcm')).toBe(false);
            expect(missingMediaStore.value?.items.map((item) => item.clipId)).toEqual(['unreadable-clip']);
            expect(notifyUser).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Unreadable'), 'warning');

            await expect(undo()).resolves.toEqual({ headConsumed: true });
            await expect(undo()).resolves.toEqual({ headConsumed: true });
            expect(liveClipIds()).toEqual([]);
            expect(pastEntryTypes()).toEqual([]);
        } finally {
            unreadable.mockRestore();
        }
    });

    it('brings back a deleted offline clip after a reload and lists it as missing media (#8002)', async () => {
        await addOfflineClip('kept-offline-clip', 'never-stored-kept', 'Kept', 8);
        await addOfflineClip('offline-clip', 'never-stored', 'Offline', 0);
        await removeClip('offline-clip');
        await simulateReload();
        vi.mocked(notifyUser).mockClear();

        await expect(undo()).resolves.toEqual({ headConsumed: true });

        expect(liveBufferIds()).toEqual(['never-stored-kept', 'never-stored']);
        // The rescan publishes the whole record: the clip that stayed offline keeps its row.
        expect(missingMediaStore.value?.items.map((item) => item.clipId)).toEqual([
            'kept-offline-clip',
            'offline-clip',
        ]);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Offline'), 'warning');
        expect(vi.mocked(notifyUser).mock.calls[0]?.[0]).not.toContain('Kept');
    });

    it('lists a clip an undo brings back onto audio that was already missing, without a warning (#8002)', async () => {
        await addOfflineClip('kept-sharing-clip', 'never-stored-shared', 'Kept', 8);
        await addOfflineClip('restored-sharing-clip', 'never-stored-shared', 'Restored', 0);
        await removeClip('restored-sharing-clip');
        await simulateReload();
        vi.mocked(notifyUser).mockClear();

        await expect(undo()).resolves.toEqual({ headConsumed: true });

        expect(missingMediaStore.value?.items.map((item) => item.clipId)).toEqual([
            'kept-sharing-clip',
            'restored-sharing-clip',
        ]);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('does not refuse an undo over audio that was already missing while storage cannot be read (#8002)', async () => {
        await addOfflineClip('kept-sharing-clip', 'never-stored-shared', 'Kept', 8);
        await addOfflineClip('restored-sharing-clip', 'never-stored-shared', 'Restored', 0);
        await removeClip('restored-sharing-clip');
        await simulateReload();
        const failedRead = failNextAudioStorageRead();

        try {
            await expect(undo()).resolves.toEqual({ headConsumed: true });
        } finally {
            failedRead.mockRestore();
        }

        expect(liveClipIds()).toEqual(['kept-sharing-clip', 'restored-sharing-clip']);
    });

    it('still evicts a buffer nothing references', () => {
        cacheAudioBuffer({ buffer: createAudioBuffer(), bufferId: 'orphan' });
        fillCacheWithUnrelatedBuffers('library');
        expect(audioBufferCache.has('orphan')).toBe(false);
    });

    it('keeps a restored stopped committed loop resident through more than 64 unrelated writes and plays it', () => {
        const loopId = 'restored-loop';
        const bufferId = 'restored-loop-pcm';
        const loop = {
            id: loopId,
            trackId: TRACK_ID,
            row: 0,
            column: 1,
            lengthBeats: 4,
            audioBufferId: bufferId,
            layers: [
                {
                    id: bufferId,
                    layerIndex: 0,
                    recordedAt: '2026-12-10T12:00:00.000Z',
                    muted: false,
                    volume: 1,
                },
            ],
            volume: 1,
            quantize: false,
            fadeBeats: 0.25,
        };
        committedLoopStationStore.set({ slots: [loop] });
        loopStationStore.set({
            ...loopStationStore.value!,
            slots: [{ ...loop, state: 'stopped', loopCount: 0 }],
        });
        const pcm = createAudioBuffer(0.4375);
        cacheAudioBuffer({ buffer: pcm, bufferId });
        initAudioBufferCacheAccess();

        fillCacheWithUnrelatedBuffers('loop-import');
        expect(audioBufferCache.get(bufferId)).toBe(pcm);

        const playback = createLoopPlayback();
        loopAudioEngine.playLoopStationBuffer.mockReturnValueOnce(playback);
        triggerSlot(loopId);

        expect(loopAudioEngine.playLoopStationBuffer).toHaveBeenCalledExactlyOnceWith({
            trackId: TRACK_ID,
            buffer: pcm,
            volume: loop.volume,
        });
        expect(loopStationStore.value?.slots.find((slot) => slot.id === loopId)?.state).toBe('playing');
    });

    it('rehydrates a deleted clip restored from the session undo mirror after a reload (#6067)', async () => {
        sessionStorage.removeItem('sourdaw-undo-session');
        registerProductionContracts();
        await addRecordedClip('mirror-deleted-take', 0.4375);
        await removeClip();

        await simulateReloadThroughSessionMirror();
        expect(audioBufferCache.has('mirror-deleted-take')).toBe(false);
        expect(pastEntryTypes().at(-1)).toBe('removeClip');

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(liveBufferIds()).toEqual(['mirror-deleted-take']);
        expect(residentSample('mirror-deleted-take')).toBe(Math.fround(0.4375));
        expect(audioBufferCache.has('mirror-deleted-take')).toBe(true);
    });

    it('rehydrates a deleted clip after audioBufferCache.clear() preserves its history-owned IDB record (#6067)', async () => {
        cacheAudioBuffer({ buffer: createAudioBuffer(0.125), bufferId: 'orphan-before-clear' });
        await addRecordedClip('cleared-history-take', 0.3125);
        await removeClip();
        await settleAudioPersistence();

        projectStore.set({ ...defaultProjectStoreState, loading: false });
        flushAutomergeStorageWrites();
        try {
            audioBufferCache.clear();
            await settleAudioPersistence();
        } finally {
            projectStore.set(defaultProjectStoreState);
            flushAutomergeStorageWrites();
        }
        expect(audioBufferCache.has('cleared-history-take')).toBe(false);
        await expect(audioBufferCache.restoreUnpinned(['orphan-before-clear'])).resolves.toMatchObject({
            absent: ['orphan-before-clear'],
        });

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(liveBufferIds()).toEqual(['cleared-history-take']);
        expect(residentSample('cleared-history-take')).toBe(Math.fround(0.3125));
        expect(audioBufferCache.has('cleared-history-take')).toBe(true);
    });

    it('refuses an in-flight uncached undo replay across clearRuntimeCachedAudioBuffers without leaking audio or missing-media warnings (#6067)', async () => {
        sessionStorage.removeItem('sourdaw-undo-session');
        registerProductionContracts();
        await addRecordedClip('transition-uncached-take', 0.25);
        await removeClip();
        await simulateReloadThroughSessionMirror();
        vi.mocked(notifyUser).mockClear();

        let getStarted!: () => void;
        const waitForGet = new Promise<void>((resolve) => {
            getStarted = resolve;
        });
        let releaseGet!: () => void;
        const getGate = new Promise<void>((resolve) => {
            releaseGet = resolve;
        });

        const objectStore = FakeIDBTransaction.prototype.objectStore;
        let intercepted = false;
        const objectStoreSpy = vi.spyOn(FakeIDBTransaction.prototype, 'objectStore').mockImplementation(function (
            this: InstanceType<typeof FakeIDBTransaction>,
            name: string
        ) {
            const store = objectStore.call(this, name);
            if (!intercepted && this.mode === 'readonly' && name === 'buffers') {
                intercepted = true;
                const realGet = store.get.bind(store);
                let getIntercepted = false;
                vi.spyOn(store, 'get').mockImplementation((key) => {
                    const request = realGet(key);
                    if (!getIntercepted) {
                        getIntercepted = true;
                        let successHandler: ((this: IDBRequest<unknown>, event: Event) => unknown) | null = null;
                        Object.defineProperty(request, 'onsuccess', {
                            configurable: true,
                            get: () => (event: Event) => {
                                void (async () => {
                                    await getGate;
                                    successHandler?.call(request, event);
                                })();
                            },
                            set: (handler: ((this: IDBRequest<unknown>, event: Event) => unknown) | null) => {
                                successHandler = handler;
                            },
                        });
                        getStarted();
                    }
                    return request;
                });
            }
            return store;
        });

        try {
            const pendingUndo = undo();
            await waitForGet;
            await clearRuntimeCachedAudioBuffers();
            releaseGet();

            await expect(pendingUndo).resolves.toEqual({ headConsumed: false });
        } finally {
            objectStoreSpy.mockRestore();
        }

        expect(audioBufferCache.has('transition-uncached-take')).toBe(false);
        expect(missingMediaStore.value?.items).toEqual([]);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining('the project changed before the audio finished loading'),
            'warning'
        );

        cacheAudioBuffer({ buffer: createAudioBuffer(0.5), bufferId: 'transition-uncached-take' });
        await settleAudioPersistence();
        fillCacheWithUnrelatedBuffers('evict-check');
        expect(audioBufferCache.has('transition-uncached-take')).toBe(false);
    });

    it('refuses an in-flight cached undo replay when clearRuntimeCachedAudioBuffers runs before await resumes (#6067)', async () => {
        await addRecordedClip('transition-cached-take', 0.375);
        await removeClip();
        expect(audioBufferCache.has('transition-cached-take')).toBe(true);
        vi.mocked(notifyUser).mockClear();

        const realRestoreUnpinned = audioBufferCache.restoreUnpinned.bind(audioBufferCache);
        const restoreSpy = vi
            .spyOn(audioBufferCache, 'restoreUnpinned')
            .mockImplementationOnce(async (ids, isCurrent) => {
                const result = await realRestoreUnpinned(ids, isCurrent);
                await clearRuntimeCachedAudioBuffers();
                return result;
            });

        try {
            await expect(undo()).resolves.toEqual({ headConsumed: false });
        } finally {
            restoreSpy.mockRestore();
        }

        expect(audioBufferCache.has('transition-cached-take')).toBe(false);
        expect(missingMediaStore.value?.items).toEqual([]);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining('the project changed before the audio finished loading'),
            'warning'
        );

        cacheAudioBuffer({ buffer: createAudioBuffer(0.5), bufferId: 'transition-cached-take' });
        await settleAudioPersistence();
        fillCacheWithUnrelatedBuffers('evict-check');
        expect(audioBufferCache.has('transition-cached-take')).toBe(false);
    });

    it('warns once naming both clips when a non-atomic undo unit restores two missing buffers (#8013)', async () => {
        await addStoredClip('clip-a', 'non-atomic-buf-a', 'Clip A', 0, [0.25]);
        await addStoredClip('clip-b', 'non-atomic-buf-b', 'Clip B', 8, [0.5]);
        await removeClip('clip-a');
        await removeClip('clip-b');

        const history = undoHistoryStore.value!;
        const tail = history.past.slice(-2).map((entry) => ({ ...entry, groupId: 'non-atomic-group' }));
        undoHistoryStore.set({
            past: [...history.past.slice(0, -2), ...tail],
            future: history.future,
        });
        pushUndoEntry(
            'Non-atomic marker',
            () => true,
            () => true,
            { groupId: 'non-atomic-group' }
        );

        await simulateReload();
        await deleteStoredPcm('non-atomic-buf-a');
        await deleteStoredPcm('non-atomic-buf-b');
        vi.mocked(notifyUser).mockClear();

        await expect(undo()).resolves.toEqual({ headConsumed: true });

        expect(liveClipIds()).toEqual(['clip-a', 'clip-b']);
        expect(missingMediaStore.value?.items.map((item) => item.bufferId).sort()).toEqual([
            'non-atomic-buf-a',
            'non-atomic-buf-b',
        ]);
        expect(notifyUser).toHaveBeenCalledTimes(1);
        expect(vi.mocked(notifyUser).mock.calls[0]?.[0]).toContain('Clip A');
        expect(vi.mocked(notifyUser).mock.calls[0]?.[0]).toContain('Clip B');
        expect(vi.mocked(notifyUser).mock.calls[0]?.[1]).toBe('warning');
    });

    it('warns once naming both clips when revertActionGroup restores two missing buffers (#8013)', async () => {
        await addStoredClip('agent-clip-a', 'agent-buf-a', 'Agent A', 0, [0.25]);
        await addStoredClip('agent-clip-b', 'agent-buf-b', 'Agent B', 8, [0.5]);
        await removeClip('agent-clip-a');
        await removeClip('agent-clip-b');

        const history = undoHistoryStore.value!;
        const tail = history.past.slice(-2).map((entry) => ({ ...entry, groupId: 'agent-group' }));
        undoHistoryStore.set({
            past: [...history.past.slice(0, -2), ...tail],
            future: history.future,
        });

        await simulateReload();
        await deleteStoredPcm('agent-buf-a');
        await deleteStoredPcm('agent-buf-b');
        vi.mocked(notifyUser).mockClear();

        await revertActionGroup('agent-group');

        expect(liveClipIds()).toEqual(['agent-clip-a', 'agent-clip-b']);
        expect(missingMediaStore.value?.items.map((item) => item.bufferId).sort()).toEqual([
            'agent-buf-a',
            'agent-buf-b',
        ]);
        expect(notifyUser).toHaveBeenCalledTimes(1);
        expect(vi.mocked(notifyUser).mock.calls[0]?.[0]).toContain('Agent A');
        expect(vi.mocked(notifyUser).mock.calls[0]?.[0]).toContain('Agent B');
        expect(vi.mocked(notifyUser).mock.calls[0]?.[1]).toBe('warning');
    });

    it('refuses an in-flight uncached undo replay across resetCrdtProjectAuthority without clearRuntimeCachedAudioBuffers (#8013)', async () => {
        sessionStorage.removeItem('sourdaw-undo-session');
        registerProductionContracts();
        await addRecordedClip('project-switch-take', 0.25);
        await removeClip();
        await simulateReloadThroughSessionMirror();
        vi.mocked(notifyUser).mockClear();

        let getStarted!: () => void;
        const waitForGet = new Promise<void>((resolve) => {
            getStarted = resolve;
        });
        let releaseGet!: () => void;
        const getGate = new Promise<void>((resolve) => {
            releaseGet = resolve;
        });

        const objectStore = FakeIDBTransaction.prototype.objectStore;
        let intercepted = false;
        const objectStoreSpy = vi.spyOn(FakeIDBTransaction.prototype, 'objectStore').mockImplementation(function (
            this: InstanceType<typeof FakeIDBTransaction>,
            name: string
        ) {
            const store = objectStore.call(this, name);
            if (!intercepted && this.mode === 'readonly' && name === 'buffers') {
                intercepted = true;
                const realGet = store.get.bind(store);
                let getIntercepted = false;
                vi.spyOn(store, 'get').mockImplementation((key) => {
                    const request = realGet(key);
                    if (!getIntercepted) {
                        getIntercepted = true;
                        let successHandler: ((this: IDBRequest<unknown>, event: Event) => unknown) | null = null;
                        Object.defineProperty(request, 'onsuccess', {
                            configurable: true,
                            get: () => (event: Event) => {
                                void (async () => {
                                    await getGate;
                                    successHandler?.call(request, event);
                                })();
                            },
                            set: (handler: ((this: IDBRequest<unknown>, event: Event) => unknown) | null) => {
                                successHandler = handler;
                            },
                        });
                        getStarted();
                    }
                    return request;
                });
            }
            return store;
        });

        try {
            const pendingUndo = undo();
            await waitForGet;
            resetCrdtProjectAuthority('mid-read project switch');
            releaseGet();

            await expect(pendingUndo).resolves.toEqual({ headConsumed: false });
        } finally {
            objectStoreSpy.mockRestore();
        }

        expect(audioBufferCache.has('project-switch-take')).toBe(false);
        expect(missingMediaStore.value?.items).toEqual([]);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining('the project changed before the audio finished loading'),
            'warning'
        );
    });

    it('refuses a redo while storage cannot be read after reload and loads the audio on retry (#8013)', async () => {
        await addRecordedClip('import-unreadable-redo', 0.625);
        await undo();
        await simulateReload();
        vi.mocked(notifyUser).mockClear();
        const failedRead = failNextAudioStorageRead();

        try {
            await redo();
        } finally {
            failedRead.mockRestore();
        }

        expect(liveBufferIds()).toEqual([]);
        expect(futureEntryTypes()).toEqual(['addClip']);
        expect(missingMediaStore.value?.items).toEqual([]);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining('could not be read from storage'),
            'warning'
        );

        await redo();
        expect(liveBufferIds()).toEqual(['import-unreadable-redo']);
        expect(residentSample('import-unreadable-redo')).toBe(0.625);
    });

    it('refuses an atomic group undo while storage cannot be read after reload and restores both on retry (#8013)', async () => {
        await addStoredClip('group-clip-a', 'group-unreadable-a', 'Group A', 0, [0.25]);
        await addStoredClip('group-clip-b', 'group-unreadable-b', 'Group B', 8, [0.75]);
        await removeClip('group-clip-a');
        await removeClip('group-clip-b');

        const history = undoHistoryStore.value!;
        const tail = history.past.slice(-2).map((entry) => ({ ...entry, groupId: 'atomic-unreadable-group' }));
        undoHistoryStore.set({
            past: [...history.past.slice(0, -2), ...tail],
            future: history.future,
        });

        await simulateReload();
        vi.mocked(notifyUser).mockClear();
        const failedRead = failNextAudioStorageRead();

        try {
            await expect(undo()).resolves.toEqual({ headConsumed: false });
        } finally {
            failedRead.mockRestore();
        }

        expect(liveClipIds()).toEqual([]);
        expect(pastEntryTypes()).toEqual(['addClip', 'addClip', 'removeClip', 'removeClip']);
        expect(futureEntryTypes()).toEqual([]);
        expect(missingMediaStore.value?.items).toEqual([]);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining('could not be read from storage'),
            'warning'
        );

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(liveClipIds()).toEqual(['group-clip-a', 'group-clip-b']);
        expect(residentSample('group-unreadable-a')).toBe(0.25);
        expect(residentSample('group-unreadable-b')).toBe(0.75);
    });

    it('releases the runtime loop owner and its overdub history holds through real Clear, then restores it stopped through Undo with its PCM still resident', async () => {
        const loopId = 'production-restored-loop';
        const initialBufferId = 'production-restored-loop-base';
        const loop = {
            id: loopId,
            trackId: TRACK_ID,
            row: 0,
            column: 1,
            lengthBeats: 4,
            audioBufferId: initialBufferId,
            layers: [
                {
                    id: initialBufferId,
                    layerIndex: 0,
                    recordedAt: '2026-12-10T12:00:00.000Z',
                    muted: false,
                    volume: 1,
                },
            ],
            volume: 1,
            quantize: false,
            fadeBeats: 0.25,
        };
        committedLoopStationStore.set({ slots: [loop] });
        loopStationStore.set({
            ...loopStationStore.value!,
            slots: [{ ...loop, state: 'stopped', loopCount: 0 }],
        });
        cacheAudioBuffer({ buffer: createAudioBuffer(0.4375), bufferId: initialBufferId });
        registerProductionContracts();
        registerProjectSlotProjections();
        initAudioBufferCacheAccess();
        await settleAudioPersistence();

        const trackState = trackStore.value;
        const armedTrack = trackState?.tracks.find((candidate) => candidate.id === TRACK_ID);
        if (!trackState || !armedTrack) {
            throw new Error('Expected the harness audio track for the overdub');
        }
        trackStore.set({
            ...trackState,
            tracks: trackState.tracks.map((candidate) =>
                candidate.id === TRACK_ID ? { ...candidate, armed: true, inputId: 'loop-input' } : candidate
            ),
        });

        const playback = createLoopPlayback();
        playback.openOverdubPreview.mockReturnValue({
            prepare: vi.fn().mockResolvedValue(undefined),
            finish: vi.fn(() => undefined),
            dispose: vi.fn(),
        });
        playback.prepareBufferReplacement.mockReturnValue({ commit: vi.fn(), cancel: vi.fn() });
        loopAudioEngine.playLoopStationBuffer.mockReturnValueOnce(playback);
        loopAudioEngine.audioContext = createOverdubAudioContext();
        loopAudioEngine.compensationDelay = 0;
        const capture = createOverdubCapture();
        loopAudioEngine.startLoopStationCapture.mockReturnValueOnce(capture.handle);

        triggerSlot(loopId);
        await executeAppAction({ type: 'toggleLoopRecord', payload: { slotId: loopId } });
        expect(loopStationStore.value?.slots.find((slot) => slot.id === loopId)?.state).toBe('overdubbing');

        const frame = { sampleZeroContextFrame: 0, sampleRate: 48_000 };
        capture.firstFrame.resolve(frame);
        await capture.handle.firstFrame;
        await executeAppAction({ type: 'toggleLoopRecord', payload: { slotId: loopId } });
        capture.terminal.resolve({
            ...frame,
            kind: 'completed',
            buffer: createAudioBuffer(0.25),
            inputLatencySeconds: 0,
            correctedQuanta: 0,
        });
        await vi.waitFor(
            () => {
                const committed = committedLoopStationStore.value?.slots.find((slot) => slot.id === loopId);
                expect(committed?.layers).toHaveLength(2);
            },
            { timeout: 5_000 }
        );
        await settleAudioPersistence();

        const overdubbed = committedLoopStationStore.value?.slots.find((slot) => slot.id === loopId);
        if (!overdubbed) {
            throw new Error('Expected the overdub to be committed');
        }
        expect(overdubbed.audioBufferId).not.toBe(initialBufferId);

        stopAllSlots();
        const stoppedPad = loopStationStore.value?.slots.find((slot) => slot.id === loopId);
        expect(stoppedPad).toMatchObject({ state: 'stopped', overdubHistory: 'undo' });
        const ownerAndHistoryHolds = loopAudioEngine.cacheHolds.filter((hold) => hold.release.mock.calls.length === 0);
        expect(ownerAndHistoryHolds).toHaveLength(2);

        // The recorded overdub is its own history step, so app Undo removes it alone.
        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(committedLoopStationStore.value?.slots).toEqual([loop]);
        expect(residentSample(initialBufferId)).toBe(Math.fround(0.4375));
        await redo();
        expect(committedLoopStationStore.value?.slots).toEqual([overdubbed]);

        await executeAppAction({
            type: 'editLoopStationSlot',
            payload: { kind: 'clear', slotId: loopId, expectedBufferId: overdubbed.audioBufferId },
        });
        expect(committedLoopStationStore.value?.slots).toEqual([]);
        const clearedPad = loopStationStore.value?.slots.find((slot) => slot.id === loopId);
        expect(clearedPad).toMatchObject({
            id: loopId,
            state: 'empty',
            lengthBeats: 0,
            layers: [],
            loopCount: 0,
        });
        expect(clearedPad).not.toHaveProperty('audioBufferId');
        expect(loopAudioEngine.cacheHolds.every((hold) => hold.release.mock.calls.length === 1)).toBe(true);

        const holdsBeforeUndo = loopAudioEngine.cacheHolds.length;
        const playCallsBeforeUndo = loopAudioEngine.playLoopStationBuffer.mock.calls.length;
        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(committedLoopStationStore.value?.slots).toEqual([overdubbed]);
        const restoredPad = loopStationStore.value?.slots.find((slot) => slot.id === loopId);
        expect(restoredPad).toMatchObject({ ...overdubbed, state: 'stopped', loopCount: 0 });
        expect(loopAudioEngine.cacheHolds).toHaveLength(holdsBeforeUndo);
        expect(loopAudioEngine.playLoopStationBuffer).toHaveBeenCalledTimes(playCallsBeforeUndo);
        expect(loopAudioEngine.cacheHolds.every((hold) => hold.release.mock.calls.length === 1)).toBe(true);

        await settleAudioPersistence();
        const restoredBufferId = overdubbed.audioBufferId;
        const restoredPcm = audioBufferCache.get(restoredBufferId);
        if (!restoredPcm) {
            throw new Error('Expected the restored loop PCM to be resident before the unrelated writes');
        }
        fillCacheWithUnrelatedBuffers('loop-residency');
        expect(audioBufferCache.get(restoredBufferId)).toBe(restoredPcm);

        const resumedPlayback = createLoopPlayback();
        loopAudioEngine.playLoopStationBuffer.mockReturnValueOnce(resumedPlayback);
        triggerSlot(loopId);
        expect(loopAudioEngine.playLoopStationBuffer).toHaveBeenLastCalledWith({
            trackId: TRACK_ID,
            buffer: restoredPcm,
            volume: overdubbed.volume,
        });
        expect(loopStationStore.value?.slots.find((slot) => slot.id === loopId)?.state).toBe('playing');
    });
});
