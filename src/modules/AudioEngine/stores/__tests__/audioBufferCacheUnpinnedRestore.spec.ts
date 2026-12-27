import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

import {
    BUFFER_STORE,
    CHECKPOINT_AUDIO_VERSION_META_STORE,
    CHECKPOINT_AUDIO_VERSION_STORE,
    CHECKPOINT_RETENTION_STORE,
    flushIndexedDbTasks,
    installFakeAudioIndexedDb,
    META_STORE,
    RECOVERY_STORE,
    type FakeAudioIndexedDbControls,
} from './fakeAudioBufferIndexedDb';
import {
    createAudioBuffer,
    createTestContext,
    installTestAudioBufferConstructor,
} from './preparedAudioBufferTestSupport';

// Each realm is one launch: a fresh module instance over the same storage.
type AudioRealm = {
    cache: typeof import('../../useCases/cacheAudioBuffer').cacheAudioBuffer;
    clearRuntime: typeof import('../audioBufferCache').clearRuntimeAudioBufferCache;
    ensure: typeof import('../../useCases/ensureCachedAudioBuffersDurable').ensureCachedAudioBuffersDurable;
    gcFreeze: typeof import('../audioBufferCache').audioBufferCache.garbageCollectFreezeFiles;
    get: typeof import('../../useCases/getCachedAudioBuffer').getCachedAudioBuffer;
    has: typeof import('../audioBufferCache').audioBufferCache.has;
    holdForSession: typeof import('../../useCases/holdAudioBufferForSession').holdAudioBufferForSession;
    persistPrepared: typeof import('../audioBufferCache').audioBufferCache.persistPreparedBuffer;
    prepare: typeof import('../../useCases/prepareCachedAudioBuffersFromIdb').prepareCachedAudioBuffersFromIdb;
    publication: typeof import('../audioBufferCache').audioBufferCache.readRuntimeMaterialPublication;
    remove: typeof import('../audioBufferCache').audioBufferCache.remove;
    restoreUnpinned: typeof import('../../useCases/restoreUnpinnedAudioBuffersFromIdb').restoreUnpinnedAudioBuffersFromIdb;
    restoreStored: typeof import('../audioBufferCache').audioBufferCache.restoreUnpinned;
    setWithFreeze: typeof import('../audioBufferCache').audioBufferCache.set;
};

const CURRENT_STORES = [
    BUFFER_STORE,
    META_STORE,
    RECOVERY_STORE,
    CHECKPOINT_RETENTION_STORE,
    CHECKPOINT_AUDIO_VERSION_STORE,
    CHECKPOINT_AUDIO_VERSION_META_STORE,
] as const;
// MUST mirror MAX_AUDIO_BUFFER_ENTRIES in ../audioBufferCache.ts.
const MAX_AUDIO_BUFFER_ENTRIES = 64;

let controls: FakeAudioIndexedDbControls;
let lockManager: ReturnType<typeof createControlledLockManager>;
let realms: AudioRealm[];

function runtimeBuffer(value: number): AudioBuffer {
    const buffer = createAudioBuffer({ length: 1, sampleRate: 48_000 });
    buffer.getChannelData(0)[0] = value;
    return buffer;
}

function audioContext(): BaseAudioContext {
    return createTestContext(
        vi.fn((_numberOfChannels: number, length: number, sampleRate: number) =>
            createAudioBuffer({ length, sampleRate })
        )
    );
}

function cachedSample(realm: AudioRealm, id: string): number | null {
    return realm.get({ bufferId: id })?.getChannelData(0)[0] ?? null;
}

async function loadRealm(): Promise<AudioRealm> {
    const [cache, store, ensure, get, hold, prepare, restoreUnpinned, ownership] = await Promise.all([
        import('../../useCases/cacheAudioBuffer'),
        import('../audioBufferCache'),
        import('../../useCases/ensureCachedAudioBuffersDurable'),
        import('../../useCases/getCachedAudioBuffer'),
        import('../../useCases/holdAudioBufferForSession'),
        import('../../useCases/prepareCachedAudioBuffersFromIdb'),
        import('../../useCases/restoreUnpinnedAudioBuffersFromIdb'),
        import('../durableAudioBufferOwnership'),
    ]);
    ownership.setDurableAudioBufferOwnershipProvider(() => Promise.resolve([]));
    const references = await import('../liveAudioBufferReferences');
    references.setLiveAudioBufferReferenceReader(() => []);
    references.setHistoryAudioBufferReferenceReader(() => []);
    const realm: AudioRealm = {
        cache: cache.cacheAudioBuffer,
        clearRuntime: store.clearRuntimeAudioBufferCache,
        ensure: ensure.ensureCachedAudioBuffersDurable,
        gcFreeze: store.audioBufferCache.garbageCollectFreezeFiles,
        get: get.getCachedAudioBuffer,
        has: store.audioBufferCache.has,
        holdForSession: hold.holdAudioBufferForSession,
        persistPrepared: store.audioBufferCache.persistPreparedBuffer,
        prepare: prepare.prepareCachedAudioBuffersFromIdb,
        publication: store.audioBufferCache.readRuntimeMaterialPublication,
        remove: store.audioBufferCache.remove,
        restoreUnpinned: restoreUnpinned.restoreUnpinnedAudioBuffersFromIdb,
        restoreStored: store.audioBufferCache.restoreUnpinned,
        setWithFreeze: store.audioBufferCache.set,
    };
    realms.push(realm);
    return realm;
}

async function persistSample(realm: AudioRealm, id: string, value: number): Promise<void> {
    await persistBuffer(realm, id, runtimeBuffer(value));
}

async function persistBuffer(realm: AudioRealm, id: string, buffer: AudioBuffer): Promise<void> {
    realm.cache({ bufferId: id, buffer });
    const receipt = await realm.ensure([id]);
    if (receipt.status !== 'durable') {
        throw new Error(`Expected durable receipt, received ${receipt.status}`);
    }
    receipt.release();
}

/** Unprotected writes enough to evict every buffer nothing protects. */
function evictUnprotected(realm: AudioRealm): void {
    for (let index = 0; index < MAX_AUDIO_BUFFER_ENTRIES; index++) {
        realm.cache({ bufferId: `filler-${index}`, buffer: runtimeBuffer(index / MAX_AUDIO_BUFFER_ENTRIES) });
    }
}

/**
 * From now on, rebuilding a buffer at this sample rate from its stored record
 * throws, as Chromium does when a stored blob can no longer be read back.
 * Storage itself stays readable.
 */
function breakStoredAudioAtSampleRate(sampleRate: number): void {
    const ReadableAudioBuffer = globalThis.AudioBuffer;
    class UnreadableAudioBuffer extends ReadableAudioBuffer {
        constructor(options: AudioBufferOptions) {
            if (options.sampleRate === sampleRate) {
                throw new DOMException('The stored audio cannot be read', 'NotReadableError');
            }
            super(options);
        }
    }
    vi.stubGlobal('AudioBuffer', UnreadableAudioBuffer);
}

const AUDIO_STORAGE_LOCK = 'sourdaw:project-audio-storage';

/** Every storage write queued so far has settled once this resolves. */
async function settleQueuedWrites(): Promise<void> {
    await lockManager.locks.request(AUDIO_STORAGE_LOCK, { mode: 'exclusive' }, async () => undefined);
}

/** Holds the storage lock, so every write queued meanwhile stays pending. */
async function holdStorageWrites(): Promise<{ release: () => Promise<void> }> {
    let granted!: () => void;
    let releaseLock!: () => void;
    const grant = new Promise<void>((resolve) => {
        granted = resolve;
    });
    const held = lockManager.locks.request(AUDIO_STORAGE_LOCK, { mode: 'exclusive' }, () => {
        granted();
        return new Promise<void>((resolve) => {
            releaseLock = resolve;
        });
    });
    await grant;
    return {
        release: async () => {
            releaseLock();
            await held;
            await settleQueuedWrites();
        },
    };
}

/** A later launch: the stored records survive, nothing is resident. */
async function relaunch(): Promise<AudioRealm> {
    vi.resetModules();
    return loadRealm();
}

describe('restoring stored audio without pinning it', () => {
    beforeEach(() => {
        vi.resetModules();
        lockManager = createControlledLockManager();
        vi.stubGlobal('navigator', { ...navigator, locks: lockManager.locks });
        installTestAudioBufferConstructor();
        controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        realms = [];
    });

    afterEach(async () => {
        for (const realm of realms) {
            realm.clearRuntime();
        }
        await settleQueuedWrites();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('restores PCM an earlier launch stored and leaves the stored record as it is', async () => {
        const earlier = await loadRealm();
        await persistSample(earlier, 'stored-sample', 0.25);
        const later = await relaunch();
        expect(cachedSample(later, 'stored-sample')).toBeNull();
        controls.resetByteCounters();

        const { absentIds, initiallyUncachedIds, restoredBuffers, release } = await later.restoreUnpinned({
            bufferIds: ['stored-sample'],
        });
        const restored = restoredBuffers.get('stored-sample');
        release();
        // Already persisted: a durable receipt needs no write either.
        const receipt = await later.ensure(['stored-sample']);
        if (receipt.status === 'durable') {
            receipt.release();
        }
        await flushIndexedDbTasks();
        const cached = later.get({ bufferId: 'stored-sample' });

        expect(absentIds).toEqual([]);
        expect(initiallyUncachedIds).toEqual(['stored-sample']);
        expect(restoredBuffers.size).toBe(1);
        expect(restored).toBeDefined();
        expect(cached).toBe(restored);
        expect(cached?.getChannelData(0)[0]).toBe(Math.fround(0.25));
        expect(receipt.status).toBe('durable');
        expect(controls.bytesWritten()).toBe(0);
        expect(controls.committed.get('stored-sample')?.channelData[0]?.[0]).toBe(Math.fround(0.25));
    });

    it('leaves the pinned set of the open project as it is', async () => {
        const earlier = await loadRealm();
        await persistSample(earlier, 'project-clip', 0.5);
        await persistSample(earlier, 'preview-sample', 0.25);
        const later = await relaunch();
        const projectLoad = await later.prepare({ audioContext: audioContext(), bufferIds: ['project-clip'] });
        expect(projectLoad?.publish()).toBe(1);

        const { release } = await later.restoreUnpinned({ bufferIds: ['preview-sample'] });
        release();
        evictUnprotected(later);

        expect(cachedSample(later, 'project-clip')).toBe(Math.fround(0.5));
        expect(cachedSample(later, 'preview-sample')).toBeNull();
    });

    it('reports an id with no stored record absent and leaves it out of the cache', async () => {
        const earlier = await loadRealm();
        await persistSample(earlier, 'stored-sample', 0.25);
        const later = await relaunch();

        const { absentIds, release } = await later.restoreUnpinned({
            bufferIds: ['stored-sample', 'never-stored'],
        });
        release();

        expect(absentIds).toEqual(['never-stored']);
        expect(later.get({ bufferId: 'never-stored' })).toBeNull();
        expect(cachedSample(later, 'stored-sample')).toBe(Math.fround(0.25));
    });

    it('restores an evicted sample whose write is still pending from the PCM this session holds', async () => {
        const realm = await loadRealm();
        const writes = await holdStorageWrites();
        realm.cache({ bufferId: 'pending-sample', buffer: runtimeBuffer(0.25) });
        evictUnprotected(realm);
        await flushIndexedDbTasks();
        expect(cachedSample(realm, 'pending-sample')).toBeNull();
        expect(controls.committed.has('pending-sample')).toBe(false);
        controls.resetByteCounters();

        const { absentIds, release } = await realm.restoreUnpinned({ bufferIds: ['pending-sample'] });
        release();
        const bytesWrittenByRestore = controls.bytesWritten();
        await writes.release();

        expect(absentIds).toEqual([]);
        expect(cachedSample(realm, 'pending-sample')).toBe(Math.fround(0.25));
        expect(bytesWrittenByRestore).toBe(0);
    });

    it('restores an evicted sample whose write failed from the PCM this session holds', async () => {
        const realm = await loadRealm();
        controls.failRequestsFrom(BUFFER_STORE);
        realm.cache({ bufferId: 'failed-sample', buffer: runtimeBuffer(0.25) });
        evictUnprotected(realm);
        await settleQueuedWrites();
        controls.allowRequests();
        expect(cachedSample(realm, 'failed-sample')).toBeNull();
        expect(controls.committed.has('failed-sample')).toBe(false);
        controls.resetByteCounters();

        const { absentIds, release } = await realm.restoreUnpinned({ bufferIds: ['failed-sample'] });
        release();
        await flushIndexedDbTasks();

        expect(absentIds).toEqual([]);
        expect(cachedSample(realm, 'failed-sample')).toBe(Math.fround(0.25));
        expect(controls.bytesWritten()).toBe(0);
    });

    it('reports a sample this session removed absent', async () => {
        const realm = await loadRealm();
        await persistSample(realm, 'removed-sample', 0.25);
        realm.remove('removed-sample');
        await settleQueuedWrites();
        expect(controls.committed.has('removed-sample')).toBe(false);

        const { absentIds, release } = await realm.restoreUnpinned({ bufferIds: ['removed-sample'] });
        release();

        expect(absentIds).toEqual(['removed-sample']);
        expect(realm.get({ bufferId: 'removed-sample' })).toBeNull();
    });

    it('reports nothing absent and restores nothing when storage cannot be read', async () => {
        const earlier = await loadRealm();
        await persistSample(earlier, 'stored-sample', 0.25);
        const later = await relaunch();
        controls.failRequestsFrom(BUFFER_STORE);

        const { absentIds, release } = await later.restoreUnpinned({
            bufferIds: ['stored-sample', 'never-stored'],
        });
        release();
        controls.allowRequests();

        expect(absentIds).toEqual([]);
        expect(later.get({ bufferId: 'stored-sample' })).toBeNull();
        expect(later.get({ bufferId: 'never-stored' })).toBeNull();
    });

    it('restores the readable records of a batch and keeps one whose audio cannot be rebuilt out, not absent', async () => {
        const earlier = await loadRealm();
        await persistSample(earlier, 'readable-sample', 0.25);
        await persistBuffer(earlier, 'unreadable-sample', createAudioBuffer({ length: 1, sampleRate: 44_100 }));
        const later = await relaunch();
        const { logger } = await import('#/infra/logger/appLogger');
        const warn = vi.spyOn(logger, 'warn');
        breakStoredAudioAtSampleRate(44_100);

        const { absent, readFailed, restored } = await later.restoreStored(['readable-sample', 'unreadable-sample']);

        expect(readFailed).toBe(false);
        expect([...restored.keys()]).toEqual(['readable-sample']);
        expect(cachedSample(later, 'readable-sample')).toBe(Math.fround(0.25));
        expect(absent).toEqual([]);
        expect(later.has('unreadable-sample')).toBe(false);
        expect(warn).toHaveBeenCalledExactlyOnceWith(
            expect.any(String),
            expect.objectContaining({ id: 'unreadable-sample' })
        );
    });

    it('keeps out a stored record another launch wrote over the one this session stored', async () => {
        const first = await loadRealm();
        await persistSample(first, 'shared-sample', 0.25);
        evictUnprotected(first);
        await flushIndexedDbTasks();
        expect(cachedSample(first, 'shared-sample')).toBeNull();
        vi.resetModules();
        const second = await loadRealm();
        await persistSample(second, 'shared-sample', 0.75);
        expect(controls.committed.get('shared-sample')?.channelData[0]?.[0]).toBe(Math.fround(0.75));

        const { absentIds, release } = await first.restoreUnpinned({ bufferIds: ['shared-sample'] });
        release();

        expect(absentIds).toEqual([]);
        expect(first.get({ bufferId: 'shared-sample' })).toBeNull();
    });

    it('skips a stale fenced read without displacing a newer same-ID cache entry', async () => {
        const earlier = await loadRealm();
        await persistSample(earlier, 'stored-sample', 0.25);
        const later = await relaunch();
        const newer = runtimeBuffer(0.75);
        let replaced = false;
        let newerRevision: number | undefined;

        const { restoredBuffers, release } = await later.restoreUnpinned({
            bufferIds: ['stored-sample'],
            isCurrent: () => {
                if (controls.bytesRead() === 0) {
                    return true;
                }
                if (!replaced) {
                    replaced = true;
                    later.cache({ bufferId: 'stored-sample', buffer: newer });
                    newerRevision = later.publication('stored-sample', newer);
                }
                return false;
            },
        });
        release();

        expect(replaced).toBe(true);
        expect(newerRevision).toEqual(expect.any(Number));
        expect(restoredBuffers.has('stored-sample')).toBe(false);
        expect(later.get({ bufferId: 'stored-sample' })).toBe(newer);
        expect(cachedSample(later, 'stored-sample')).toBe(Math.fround(0.75));
        expect(later.publication('stored-sample', newer)).toBe(newerRevision);
    });

    it('keeps out a record a prepared lease still holds', async () => {
        const earlier = await loadRealm();
        const persisted = await earlier.persistPrepared({
            id: 'leased-sample',
            buffer: runtimeBuffer(0.25),
            leaseId: 'leased-sample-lease',
        });
        expect(persisted.status).toBe('persisted');
        const later = await relaunch();

        const { absentIds, release } = await later.restoreUnpinned({ bufferIds: ['leased-sample'] });
        release();

        expect(absentIds).toEqual([]);
        expect(later.get({ bufferId: 'leased-sample' })).toBeNull();
    });

    it('holds a buffer for this session without writing it over the stored record', async () => {
        const earlier = await loadRealm();
        await persistSample(earlier, 'held-sample', 0.25);
        const later = await relaunch();
        const storedRecord = structuredClone(controls.committed.get('held-sample'));
        const storedMeta = structuredClone(controls.committedMeta.get('held-sample'));
        controls.resetByteCounters();

        later.holdForSession({ bufferId: 'held-sample', buffer: runtimeBuffer(0.75) });
        await settleQueuedWrites();
        await flushIndexedDbTasks();

        expect(later.has('held-sample')).toBe(true);
        expect(controls.bytesWritten()).toBe(0);
        expect(controls.committed.get('held-sample')).toEqual(storedRecord);
        expect(controls.committedMeta.get('held-sample')).toEqual(storedMeta);
        expect(cachedSample(later, 'held-sample')).toBe(Math.fround(0.75));
    });

    it('drops the PCM of a failed write once a buffer is held for this session in its place', async () => {
        const realm = await loadRealm();
        controls.failRequestsFrom(BUFFER_STORE);
        realm.cache({ bufferId: 'held-sample', buffer: runtimeBuffer(0.25) });
        await settleQueuedWrites();
        controls.allowRequests();
        expect(controls.committed.has('held-sample')).toBe(false);

        realm.holdForSession({ bufferId: 'held-sample', buffer: runtimeBuffer(0.75) });
        controls.resetByteCounters();
        // The failed write's retry would store the PCM the hold replaced.
        const receipt = await realm.ensure(['held-sample']);
        if (receipt.status === 'durable') {
            receipt.release();
        }
        await settleQueuedWrites();

        expect(receipt.status).toBe('failed');
        expect(controls.bytesWritten()).toBe(0);
        expect(controls.committed.has('held-sample')).toBe(false);
        expect(cachedSample(realm, 'held-sample')).toBe(Math.fround(0.75));

        evictUnprotected(realm);
        await settleQueuedWrites();
        expect(cachedSample(realm, 'held-sample')).toBeNull();
        const { absentIds, release } = await realm.restoreUnpinned({ bufferIds: ['held-sample'] });
        release();

        expect(absentIds).toEqual([]);
        expect(realm.get({ bufferId: 'held-sample' })).toBeNull();
    });

    it('restores a legacy stored record without metadata the same way project load does, while keeping corrupt records out', async () => {
        const later = await relaunch();
        controls.committed.set('legacy-sample', {
            sampleRate: 48_000,
            numberOfChannels: 1,
            channelData: [new Float32Array([0.375])],
        });
        controls.committed.set('corrupt-legacy', {
            sampleRate: 48_000,
            numberOfChannels: 2,
            channelData: [new Float32Array([0.5])],
        });

        const { absent, readFailed, restored } = await later.restoreStored(['legacy-sample', 'corrupt-legacy']);

        expect(readFailed).toBe(false);
        expect(absent).toEqual([]);
        expect([...restored.keys()]).toEqual(['legacy-sample']);
        expect(cachedSample(later, 'legacy-sample')).toBe(Math.fround(0.375));
        expect(later.has('corrupt-legacy')).toBe(false);
    });

    it('does not publish restored PCM into a new project after clearRuntimeAudioBufferCache supersedes an in-flight read', async () => {
        const earlier = await loadRealm();
        await persistSample(earlier, 'outgoing-history', 0.25);
        const later = await relaunch();

        const originalOpen = globalThis.indexedDB.open.bind(globalThis.indexedDB);
        let openStarted!: () => void;
        const waitForOpen = new Promise<void>((resolve) => {
            openStarted = resolve;
        });
        let allowOpenToComplete!: () => void;
        const openGate = new Promise<void>((resolve) => {
            allowOpenToComplete = resolve;
        });
        const openSpy = vi.spyOn(globalThis.indexedDB, 'open').mockImplementation((name, version) => {
            openSpy.mockRestore();
            const request = originalOpen(name, version);
            let successHandler: ((this: IDBRequest<IDBDatabase>, event: Event) => unknown) | null = null;
            Object.defineProperty(request, 'onsuccess', {
                configurable: true,
                get: () => () => {
                    void (async () => {
                        await openGate;
                        successHandler?.call(request, new Event('success'));
                    })();
                },
                set: (handler: ((this: IDBRequest<IDBDatabase>, event: Event) => unknown) | null) => {
                    successHandler = handler;
                },
            });
            openStarted();
            return request;
        });

        try {
            const pending = later.restoreStored(['outgoing-history']);
            await waitForOpen;
            later.clearRuntime();
            allowOpenToComplete();

            const result = await pending;
            expect(result.restored.size).toBe(0);
            expect(result.absent).toEqual([]);
            expect(result.readFailed).toBe(false);
            expect(result.superseded).toBe(true);
            expect(later.has('outgoing-history')).toBe(false);
        } finally {
            openSpy.mockRestore();
        }
    });

    it('preserves freezeProjectId ownership metadata when restoring a history-only freeze buffer after reload', async () => {
        const earlier = await loadRealm();
        earlier.setWithFreeze('freeze-history', runtimeBuffer(0.625), { freezeProjectId: 100 });
        const receipt = await earlier.ensure(['freeze-history']);
        expect(receipt.status).toBe('durable');
        if (receipt.status === 'durable') {
            receipt.release();
        }
        const later = await relaunch();

        const { release } = await later.restoreUnpinned({ bufferIds: ['freeze-history'] });
        release();
        delete controls.committedMeta.get('freeze-history')?.freezeProjectId;

        await later.gcFreeze({ activeIds: new Set(), projectId: 200 });
        expect(later.has('freeze-history')).toBe(true);

        await later.gcFreeze({ activeIds: new Set(), projectId: 100 });
        expect(later.has('freeze-history')).toBe(false);
    });

    it('preserves freezeProjectId ownership metadata when restoring an unpersisted session freeze buffer', async () => {
        const realm = await loadRealm();
        controls.failRequestsFrom(BUFFER_STORE);
        realm.setWithFreeze('freeze-session', runtimeBuffer(0.625), { freezeProjectId: 100 });
        evictUnprotected(realm);
        await settleQueuedWrites();
        controls.allowRequests();

        const { release } = await realm.restoreUnpinned({ bufferIds: ['freeze-session'] });
        release();

        await realm.gcFreeze({ activeIds: new Set(), projectId: 200 });
        expect(realm.has('freeze-session')).toBe(true);

        await realm.gcFreeze({ activeIds: new Set(), projectId: 100 });
        expect(realm.has('freeze-session')).toBe(false);
    });
});
