import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

import {
    BUFFER_STORE,
    META_STORE,
    flushIndexedDbTasks,
    installFakeAudioIndexedDb,
    type FakeAudioIndexedDbControls,
    type StoredAudioBuffer,
} from './fakeAudioBufferIndexedDb';

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 10_000_000_000_000;
const THIRTY_ONE_DAYS_AGO = NOW - 31 * DAY_MS;
const STORAGE_LOCK = 'sourdaw:project-audio-storage';

async function importRoutes() {
    const [cacheModule, byAgeModule, bySizeModule, seamModule, exportModule, holdModule] = await Promise.all([
        import('../audioBufferCache'),
        import('../../useCases/garbageCollectCachedAudioBuffersByAge'),
        import('../../useCases/garbageCollectCachedAudioBuffersBySize'),
        import('../durableAudioBufferOwnership'),
        import('../../useCases/openCachedAudioBufferExport'),
        import('../../useCases/openCachedAudioBufferHold'),
    ]);
    return {
        audioBufferCache: cacheModule.audioBufferCache,
        garbageCollectByAge: byAgeModule.garbageCollectCachedAudioBuffersByAge,
        garbageCollectBySize: bySizeModule.garbageCollectCachedAudioBuffersBySize,
        setOwnershipProvider: seamModule.setDurableAudioBufferOwnershipProvider,
        openExport: exportModule.openCachedAudioBufferExport,
        openHold: holdModule.openCachedAudioBufferHold,
    };
}

function record(sample: number, lastAccessed: number): StoredAudioBuffer {
    return {
        sampleRate: 48_000,
        numberOfChannels: 1,
        channelData: [new Float32Array([sample])],
        lastAccessed,
        sizeInBytes: 4,
    };
}

function residentBuffer(sample: number): AudioBuffer {
    const channel = new Float32Array([sample]);
    return {
        copyFromChannel: (destination) => destination.set(channel),
        copyToChannel: () => undefined,
        duration: 1 / 48_000,
        getChannelData: () => channel,
        length: 1,
        numberOfChannels: 1,
        sampleRate: 48_000,
    };
}

describe('audio kept available while an export reads it', () => {
    let controls: FakeAudioIndexedDbControls;
    let routes: Awaited<ReturnType<typeof importRoutes>>;
    let lockManager: ReturnType<typeof createControlledLockManager>;

    function seedStored(id: string, sample: number, lastAccessed: number, freezeProjectId?: number): void {
        controls.committed.set(id, record(sample, lastAccessed));
        const metadata = { lastAccessed, sizeInBytes: 4 };
        if (freezeProjectId === undefined) {
            controls.committedMeta.set(id, metadata);
        } else {
            controls.committedMeta.set(id, { ...metadata, freezeProjectId });
        }
    }

    function expectStorageLockFree(): Promise<unknown> {
        return lockManager.locks.request(STORAGE_LOCK, { mode: 'exclusive' }, async () => undefined);
    }

    beforeEach(async () => {
        vi.resetModules();
        lockManager = createControlledLockManager();
        vi.stubGlobal('navigator', { ...navigator, locks: lockManager.locks });
        vi.spyOn(Date, 'now').mockReturnValue(NOW);
        controls = installFakeAudioIndexedDb({ existingStores: [BUFFER_STORE, META_STORE] });
        routes = await importRoutes();
        routes.setOwnershipProvider(() => Promise.resolve([]));
    });

    afterEach(async () => {
        await expectStorageLockFree();
        await flushIndexedDbTasks();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('leaves a stored freeze render to the next sweep', async () => {
        seedStored('freeze-stored', 0.25, NOW, 200);
        const read = routes.openExport({ bufferIds: ['freeze-stored'] });
        const sweep = { activeIds: new Set<string>(), projectId: 200 };

        await routes.audioBufferCache.garbageCollectFreezeFiles(sweep);
        expect(controls.committed.has('freeze-stored')).toBe(true);

        read.release();
        await routes.audioBufferCache.garbageCollectFreezeFiles(sweep);
        expect(controls.committed.has('freeze-stored')).toBe(false);
    });

    it('leaves a resident freeze render to the next sweep', async () => {
        routes.audioBufferCache.set('freeze-resident', residentBuffer(0.5), { freezeProjectId: 200 });
        await flushIndexedDbTasks();
        const read = routes.openExport({ bufferIds: ['freeze-resident'] });
        const sweep = { activeIds: new Set<string>(), projectId: 200 };

        await routes.audioBufferCache.garbageCollectFreezeFiles(sweep);
        expect(routes.audioBufferCache.has('freeze-resident')).toBe(true);
        expect(controls.committed.has('freeze-resident')).toBe(true);

        read.release();
        await routes.audioBufferCache.garbageCollectFreezeFiles(sweep);
        expect(routes.audioBufferCache.has('freeze-resident')).toBe(false);
    });

    it.each([
        ['with', true],
        ['without', false],
    ])('leaves stale audio %s metadata to the next age sweep', async (_label, hasMetadata) => {
        seedStored('stale', 0.25, THIRTY_ONE_DAYS_AGO);
        if (!hasMetadata) {
            controls.committedMeta.delete('stale');
        }
        const read = routes.openExport({ bufferIds: ['stale'] });

        await routes.garbageCollectByAge({ maxAgeDays: 30 });
        expect(controls.committed.has('stale')).toBe(true);

        read.release();
        // The first sweep wrote metadata for a legacy row without touching its age.
        await routes.garbageCollectByAge({ maxAgeDays: 30 });
        expect(controls.committed.has('stale')).toBe(false);
    });

    it('leaves over-budget audio to the next size sweep', async () => {
        seedStored('over-budget', 0.25, NOW);
        const read = routes.openExport({ bufferIds: ['over-budget'] });

        await expect(routes.garbageCollectBySize({ maxSizeBytes: 0 })).resolves.toBe(0);
        expect(controls.committed.has('over-budget')).toBe(true);

        read.release();
        await expect(routes.garbageCollectBySize({ maxSizeBytes: 0 })).resolves.toBe(1);
        expect(controls.committed.has('over-budget')).toBe(false);
    });

    it('delays deleting removed audio until every read of it is released, holding no storage lock', async () => {
        seedStored('stored', 0.25, NOW);
        routes.audioBufferCache.set('resident', residentBuffer(0.5));
        await flushIndexedDbTasks();
        const first = routes.openExport({ bufferIds: ['resident', 'stored'] });
        const second = routes.openExport({ bufferIds: ['resident', 'stored'] });

        routes.audioBufferCache.remove('resident');
        routes.audioBufferCache.remove('stored');
        await flushIndexedDbTasks();
        await expectStorageLockFree();

        const exported = await first.exportBuffers();
        expect(Array.from(await exported.resident!.readChannelSlice(0, 0, exported.resident!.length))).toEqual([0.5]);
        expect(Object.keys(exported).sort()).toEqual(['resident', 'stored']);

        first.release();
        first.release();
        await flushIndexedDbTasks();
        expect(controls.committed.has('resident')).toBe(true);
        expect(controls.committed.has('stored')).toBe(true);

        second.release();
        await vi.waitFor(() => {
            expect(controls.committed.has('resident')).toBe(false);
            expect(controls.committed.has('stored')).toBe(false);
        });
    });

    it('keeps a resident owner that names no project over the stored one', async () => {
        routes.audioBufferCache.set('resident', residentBuffer(0.5));
        await flushIndexedDbTasks();
        controls.committedMeta.set('resident', { lastAccessed: NOW, sizeInBytes: 4, freezeProjectId: 200 });
        const read = routes.openExport({ bufferIds: ['resident'] });

        const captured = await read.exportBuffers();
        const live = await routes.audioBufferCache.exportBuffers(['resident']);
        read.release();

        expect(controls.committedMeta.get('resident')).toHaveProperty('freezeProjectId', 200);
        expect(captured.resident).toBeDefined();
        expect(captured.resident).not.toHaveProperty('freezeProjectId');
        expect(live.resident).toBeDefined();
        expect(live.resident).not.toHaveProperty('freezeProjectId');
    });

    it('keeps the audio that was resident when the read began', async () => {
        routes.audioBufferCache.set('resident', residentBuffer(0.5));
        await flushIndexedDbTasks();
        const read = routes.openExport({ bufferIds: ['resident'] });

        routes.audioBufferCache.remove('resident');
        controls.committed.delete('resident');
        controls.committedMeta.delete('resident');

        const exported = await read.exportBuffers();
        read.release();
        expect(Object.keys(exported)).toEqual(['resident']);
    });

    it('keeps a stored reader readable while an export hold is open and its source moves', async () => {
        seedStored('replaced-export', 0.25, NOW);
        const read = routes.openExport({ bufferIds: ['replaced-export'] });
        const exported = await read.exportBuffers();
        const reader = exported['replaced-export'];
        if (!reader) {
            throw new Error('Expected a stored export reader');
        }

        routes.audioBufferCache.set('replaced-export', residentBuffer(0.9));

        expect(Array.from(await reader.readChannelSlice(0, 0, reader.length))).toEqual([0.25]);
        read.release();
    });

    it('leaves out stored audio that cannot be read', async () => {
        seedStored('stored', 0.25, NOW);
        const read = routes.openExport({ bufferIds: ['stored'] });
        controls.failRequestsFrom(BUFFER_STORE);

        await expect(read.exportBuffers()).resolves.toEqual({});

        controls.allowRequests();
        read.release();
    });

    it('deletes removed audio at once when only a decode hold retains it', async () => {
        seedStored('held', 0.25, NOW);
        const hold = routes.openHold();
        hold.retain('held');

        routes.audioBufferCache.remove('held');

        await vi.waitFor(() => expect(controls.committed.has('held')).toBe(false));
        hold.release();
    });
});
