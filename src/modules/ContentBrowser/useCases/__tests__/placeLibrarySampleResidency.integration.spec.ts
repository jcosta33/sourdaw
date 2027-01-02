import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { withProjectAudioStorageLock } from '#/infra/storage/withProjectAudioStorageLock';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { setClipAudioAssetStager } from '#/modules/Arrangement/useCases';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { cacheAudioBuffer, clearRuntimeCachedAudioBuffers, getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { stageAudioBufferAsset } from '#/modules/AudioRendering/useCases';
import { collaborationStore } from '#/modules/Collaboration/stores';
import { getAssetTransfer, SharedAssetSizeError } from '#/modules/Collaboration/useCases';
import { redo, undo } from '#/modules/Command/useCases';
import { tempoMapStore } from '#/modules/Transport/stores';
import { parseSampleDragTiming } from '#/utils/sampleDragTiming';

import {
    BUFFER_ID,
    NAME,
    deferred,
    originalPcm,
    rootTracks,
    projectedTracks,
    history,
    expectOriginalPcm,
    registerSamplePlacementResidencyFixture,
} from '../../__tests__/samplePlacementResidencyFixture';
import { placeLibrarySample } from '../placeLibrarySample';

const STORAGE_LOCK = 'sourdaw:project-audio-storage';

function expectStagedOriginal(bytes: ArrayBuffer, expected: readonly (readonly number[])[]): void {
    const view = new DataView(bytes);
    const text = (offset: number, length: number) => new TextDecoder().decode(new Uint8Array(bytes, offset, length));
    expect(text(0, 4)).toBe('RIFF');
    expect(text(8, 8)).toBe('WAVEfmt ');
    expect(text(38, 4)).toBe('fact');
    expect(text(50, 4)).toBe('data');
    expect(view.getUint32(16, true)).toBe(18);
    expect(view.getUint16(20, true)).toBe(3);
    expect(view.getUint16(22, true)).toBe(2);
    expect(view.getUint32(24, true)).toBe(48_000);
    expect(view.getUint16(32, true)).toBe(8);
    expect(view.getUint16(34, true)).toBe(32);
    expect(view.getUint32(54, true)).toBe(7 * 2 * 4);
    expect(bytes.byteLength).toBe(58 + 7 * 2 * 4);
    for (let frame = 0; frame < 7; frame += 1) {
        for (let channel = 0; channel < 2; channel += 1) {
            const encoded = view.getFloat32(58 + (frame * 2 + channel) * 4, true);
            expect(encoded).toBe(expected[channel]![frame]);
        }
    }
}

async function readStoredOriginal(): Promise<unknown> {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('sourdaw-audio');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    try {
        return await new Promise<unknown>((resolve, reject) => {
            const request = database.transaction('buffers', 'readonly').objectStore('buffers').get(BUFFER_ID);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    } finally {
        database.close();
    }
}

async function holdStorageWrites() {
    const entered = deferred<void>();
    const release = deferred<void>();
    const held = navigator.locks.request(STORAGE_LOCK, { mode: 'exclusive' }, async () => {
        entered.resolve();
        await release.promise;
    });
    await entered.promise;
    return async () => {
        release.resolve();
        await held;
        await withProjectAudioStorageLock(async () => undefined);
    };
}

const batchAdmission = vi.hoisted(() => ({
    pressure: undefined as (() => void) | undefined,
    actions: [] as unknown[],
}));
vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    const executeBatch: typeof actual.executeAppActionBatch = (actions, options) => {
        batchAdmission.actions.push(actions);
        return actual.executeAppActionBatch(actions, {
            ...options,
            shouldExecute: () => {
                batchAdmission.pressure?.();
                return options?.shouldExecute?.() ?? true;
            },
        });
    };
    return { ...actual, executeAppActionBatch: executeBatch };
});

describe('stored sample placement residency', () => {
    const fixture = registerSamplePlacementResidencyFixture('stored', () => {
        batchAdmission.pressure = undefined;
        batchAdmission.actions = [];
    });

    it.each(['stored', 'pending-session'] as const)(
        'places the exact %s original as one real Undo/Redo unit',
        async (source) => {
            const original = originalPcm();
            original.copyToChannel(new Float32Array([2, -1.5, 2 ** -24]), 0);
            original.copyToChannel(new Float32Array([-1.5, 2, -(2 ** -24)]), 1);
            const expected = Array.from({ length: 2 }, (_, channel) => Array.from(original.getChannelData(channel)));
            const transfer = getAssetTransfer();
            if (!transfer) {
                throw new Error('Expected actual asset transfer');
            }
            const assetStaging = vi.spyOn(transfer, 'stageLocalAsset');
            const beforeRaw = structuredClone(rootTracks());
            const beforeProjected = structuredClone(projectedTracks());
            const priorPast = [...history().past];
            expect(priorPast).toHaveLength(1);
            if (source === 'pending-session') {
                fixture.releaseWrites = await holdStorageWrites();
            }
            cacheAudioBuffer({ bufferId: BUFFER_ID, buffer: original });
            if (source === 'stored') {
                await withProjectAudioStorageLock(async () => undefined);
            }
            fixture.evictUnprotected();
            expect(audioBufferCache.has(BUFFER_ID)).toBe(false);
            const storedBefore = await readStoredOriginal();
            if (source === 'stored') {
                expect(storedBefore).toBeDefined();
            } else {
                expect(storedBefore).toBeUndefined();
            }

            await placeLibrarySample({
                sample: { id: `user-${BUFFER_ID}`, name: NAME, audioBufferId: BUFFER_ID },
                placement: { trackId: 'target', startBeat: 8 },
                authority: { isCurrent: () => true },
                origin: 'timeline-drop',
                readTempo: () => 120,
            });
            flushAutomergeStorageWrites();

            const placed = projectedTracks()[0]!.clips;
            expect(placed).toHaveLength(1);
            const stagedBlob = assetStaging.mock.calls[0]?.[0];
            if (!stagedBlob) {
                throw new Error('Expected actual encoded staging bytes');
            }
            const stagedBytes = await stagedBlob.arrayBuffer();
            expectStagedOriginal(stagedBytes, expected);
            const expectedHash = `sha256:${createHash('sha256').update(new Uint8Array(stagedBytes)).digest('hex')}`;
            expect(placed[0]).toMatchObject({
                trackId: 'target',
                type: 'audio',
                name: NAME,
                startBeat: 8,
                endBeat: 9,
                audioBufferId: BUFFER_ID,
                assetHash: expectedHash,
            });
            expect(rootTracks()).toEqual(projectedTracks());
            expect(rootTracks()[1]).toStrictEqual(beforeRaw[1]);
            expectOriginalPcm(original);
            expect(await readStoredOriginal()).toStrictEqual(storedBefore);
            expect(history().past).toHaveLength(2);
            expect(history().past[0]).toStrictEqual(priorPast[0]);
            expect(history().past[1]?.groupLabel).toBe(`Drop sample: ${NAME}`);
            expect(history().future).toEqual([]);
            const forwardRaw = structuredClone(rootTracks());
            const forwardProjected = structuredClone(projectedTracks());
            const forwardHistoryIds = history().past.map((entry) => entry.id);
            await fixture.releaseWrites?.();
            fixture.releaseWrites = undefined;

            expect(await undo({ stepOverConflicts: false })).toMatchObject({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(rootTracks()).toStrictEqual(beforeRaw);
            expect(projectedTracks()).toStrictEqual(beforeProjected);
            expect(history().past).toStrictEqual(priorPast);
            expect(history().future).toHaveLength(1);
            await redo({ stepOverConflicts: false });
            flushAutomergeStorageWrites();
            expect(rootTracks()).toStrictEqual(forwardRaw);
            expect(projectedTracks()).toStrictEqual(forwardProjected);
            expect(history().past.map((entry) => entry.id)).toStrictEqual(forwardHistoryIds);
            expect(history().past[0]).toStrictEqual(priorPast[0]);
            expect(history().future).toEqual([]);
            expectOriginalPcm(original);
            expect(fixture.notifications).toEqual([]);

            await undo({ stepOverConflicts: false });
            fixture.evictUnprotected();
            expect(audioBufferCache.has(BUFFER_ID)).toBe(false);
        }
    );

    it('releases the exact staged lease when a late session refuses placement', async () => {
        const transfer = getAssetTransfer();
        if (!transfer) {
            throw new Error('Expected project transfer');
        }
        const release = vi.spyOn(transfer, 'releaseStagedAsset');
        const promote = vi.spyOn(transfer, 'promoteStagedAsset');
        const beforeRaw = structuredClone(rootTracks());
        const beforeHistory = history();
        const previousSession = collaborationStore.value!;
        cacheAudioBuffer({ bufferId: BUFFER_ID, buffer: originalPcm() });
        setClipAudioAssetStager(async (buffer, name) => {
            const staged = await stageAudioBufferAsset(buffer, name);
            if (!staged) {
                throw new Error('Expected staged audio');
            }
            return {
                ...staged,
                getRefusal: () => (collaborationStore.value?.isEnabled ? new SharedAssetSizeError().message : null),
            };
        });
        batchAdmission.pressure = () => {
            collaborationStore.set({ ...previousSession, isEnabled: true });
        };
        try {
            await placeLibrarySample({
                sample: { id: `user-${BUFFER_ID}`, name: NAME, audioBufferId: BUFFER_ID },
                placement: { trackId: 'target', startBeat: 8 },
                authority: { isCurrent: () => true },
                origin: 'browser-add',
                readTempo: () => 120,
            });
            expect(rootTracks()).toStrictEqual(beforeRaw);
            expect(history()).toStrictEqual(beforeHistory);
            expect(release).toHaveBeenCalledOnce();
            expect(promote).not.toHaveBeenCalled();
            expect(fixture.notifications).toMatchObject([
                    { message: new SharedAssetSizeError().message, level: 'error' },
            ]);
        } finally {
            batchAdmission.pressure = undefined;
            collaborationStore.set(previousSession);
            release.mockRestore();
            promote.mockRestore();
        }
    });

    it('refuses staging when authority is revoked during candidate restoration', async () => {
        cacheAudioBuffer({ bufferId: BUFFER_ID, buffer: originalPcm() });
        const beforeRaw = structuredClone(rootTracks());
        const beforeProjected = structuredClone(projectedTracks());
        const beforeHistory = history();
        let stageCalls = 0;
        setClipAudioAssetStager(async (buffer, name) => {
            stageCalls += 1;
            return stageAudioBufferAsset(buffer, name);
        });
        let current = true;
        const placement = placeLibrarySample({
            sample: { id: `user-${BUFFER_ID}`, name: NAME, audioBufferId: BUFFER_ID },
            placement: { trackId: 'target', startBeat: 8 },
            authority: { isCurrent: () => current },
            origin: 'timeline-drop',
            readTempo: () => 120,
        });
        current = false;
        fixture.advanceOwner();
        await placement;
        expect(stageCalls).toBe(0);
        expect(rootTracks()).toStrictEqual(beforeRaw);
        expect(projectedTracks()).toStrictEqual(beforeProjected);
        expect(history()).toStrictEqual(beforeHistory);
        fixture.evictUnprotected();
        expect(audioBufferCache.has(BUFFER_ID)).toBe(false);
        expect(fixture.notifications).toEqual([]);
    });

    it('holds the restored original through staging and commit admission, then releases it', async () => {
        const original = originalPcm();
        cacheAudioBuffer({ bufferId: BUFFER_ID, buffer: original });
        await withProjectAudioStorageLock(async () => undefined);
        fixture.evictUnprotected();
        expect(audioBufferCache.has(BUFFER_ID)).toBe(false);
        const entered = deferred<void>();
        const continueStaging = deferred<void>();
        let checkedCommitAdmission = false;
        setClipAudioAssetStager(async (buffer, name) => {
            entered.resolve();
            await continueStaging.promise;
            return stageAudioBufferAsset(buffer, name);
        });
        batchAdmission.pressure = () => {
            if (checkedCommitAdmission) {
                return;
            }
            checkedCommitAdmission = true;
            expect(rootTracks()[0]!.clips).toEqual([]);
            fixture.evictUnprotected();
            expect(audioBufferCache.has(BUFFER_ID)).toBe(true);
        };
        const placement = placeLibrarySample({
            sample: { id: `user-${BUFFER_ID}`, name: NAME, audioBufferId: BUFFER_ID },
            placement: { trackId: 'target', startBeat: 8 },
            authority: { isCurrent: () => true },
            origin: 'browser-add',
            readTempo: () => 120,
        });
        try {
            await Promise.race([
                entered.promise,
                placement.then(() => {
                    throw new Error('Placement ended before real asset staging');
                }),
            ]);
            fixture.evictUnprotected();
            expectOriginalPcm(original);
            expect(rootTracks()[0]!.clips).toEqual([]);
        } finally {
            continueStaging.resolve();
            try {
                await placement;
            } finally {
                batchAdmission.pressure = undefined;
            }
        }
        expect(checkedCommitAdmission).toBe(true);
        expect(rootTracks()).toEqual(projectedTracks());
        expect(projectedTracks()[0]!.clips).toHaveLength(1);
        expectOriginalPcm(original);
        await undo({ stepOverConflicts: false });
        fixture.evictUnprotected();
        expect(audioBufferCache.has(BUFFER_ID)).toBe(false);
        expect(fixture.notifications).toEqual([]);
    });

    it('does not publish a cold storage read after its placement authority is revoked', async () => {
        const original = originalPcm();
        cacheAudioBuffer({ bufferId: BUFFER_ID, buffer: original });
        await withProjectAudioStorageLock(async () => undefined);
        await clearRuntimeCachedAudioBuffers();
        expect(audioBufferCache.has(BUFFER_ID)).toBe(false);
        const beforeRaw = structuredClone(rootTracks());
        const beforeProjected = structuredClone(projectedTracks());
        const beforeHistory = history();
        let stageCalls = 0;
        setClipAudioAssetStager(async (buffer, name) => {
            stageCalls += 1;
            return stageAudioBufferAsset(buffer, name);
        });
        const readStarted = deferred<void>();
        const finishRead = deferred<void>();
        const { IDBObjectStore: FakeIDBObjectStore } = await import('fake-indexeddb');
        const nativeGet = FakeIDBObjectStore.prototype.get;
        vi.spyOn(FakeIDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, ...args) {
            const request = nativeGet.apply(this, args);
            if (this.name !== 'buffers' || this.transaction.mode !== 'readonly' || args[0] !== BUFFER_ID) {
                return request;
            }
            let success: ((this: IDBRequest, event: Event) => unknown) | null = null;
            Object.defineProperty(request, 'onsuccess', {
                configurable: true,
                get: () => (event: Event) => {
                    readStarted.resolve();
                    void finishRead.promise.then(() => success?.call(request, event));
                },
                set: (callback) => {
                    success = callback;
                },
            });
            return request;
        });
        let current = true;
        const placement = placeLibrarySample({
            sample: { id: `user-${BUFFER_ID}`, name: NAME, audioBufferId: BUFFER_ID },
            placement: { trackId: 'target', startBeat: 8 },
            authority: { isCurrent: () => current },
            origin: 'timeline-drop',
            readTempo: () => 120,
        });
        try {
            await Promise.race([
                readStarted.promise,
                placement.then(() => {
                    throw new Error('Placement ended before its stored PCM read completed');
                }),
            ]);
            current = false;
            fixture.advanceOwner();
            await clearRuntimeCachedAudioBuffers();
        } finally {
            finishRead.resolve();
            await placement;
        }
        const cached = getCachedAudioBuffer({ bufferId: BUFFER_ID });
        let durabilitySourceRevision: number | undefined;
        if (cached) {
            durabilitySourceRevision = audioBufferCache.readRuntimeMaterialPublication(BUFFER_ID, cached);
        }

        expect({
            cacheResident: cached !== null,
            durabilitySourceRevision,
            stageCalls,
        }).toEqual({ cacheResident: false, durabilitySourceRevision: undefined, stageCalls: 0 });
        expect(rootTracks()).toStrictEqual(beforeRaw);
        expect(projectedTracks()).toStrictEqual(beforeProjected);
        expect(history()).toStrictEqual(beforeHistory);
        expect(fixture.notifications).toEqual([]);
    });

    it.each(['staging-failure', 'stale-authority'] as const)(
        'releases restored PCM without project effects after %s',
        async (outcome) => {
            const original = originalPcm();
            cacheAudioBuffer({ bufferId: BUFFER_ID, buffer: original });
            await withProjectAudioStorageLock(async () => undefined);
            fixture.evictUnprotected();
            expect(audioBufferCache.has(BUFFER_ID)).toBe(false);
            const beforeRaw = structuredClone(rootTracks());
            const beforeProjected = structuredClone(projectedTracks());
            const beforeHistory = history();
            const entered = deferred<void>();
            const continueStaging = deferred<void>();
            let current = true;
            let staged: Awaited<ReturnType<typeof stageAudioBufferAsset>> | undefined;
            setClipAudioAssetStager(async (buffer, name) => {
                entered.resolve();
                await continueStaging.promise;
                if (outcome === 'staging-failure') {
                    throw new Error('External asset storage refused staging');
                }
                staged = await stageAudioBufferAsset(buffer, name);
                return staged;
            });
            const timing =
                outcome === 'stale-authority' ? parseSampleDragTiming({ mode: 'sync', sourceBpm: 120 }) : undefined;
            expect(timing?.mode).toBe(outcome === 'stale-authority' ? 'sync' : undefined);
            const placement = placeLibrarySample({
                sample: { timing, id: `user-${BUFFER_ID}`, name: NAME, audioBufferId: BUFFER_ID },
                placement: { trackId: 'target', startBeat: 8 },
                authority: { isCurrent: () => current },
                origin: 'timeline-drop',
                readTempo: () => 120,
            });
            try {
                await Promise.race([
                    entered.promise,
                    placement.then(() => {
                        throw new Error('Placement ended before real asset staging');
                    }),
                ]);
                fixture.evictUnprotected();
                expectOriginalPcm(original);
                if (outcome === 'stale-authority') {
                    current = false;
                }
            } finally {
                continueStaging.resolve();
                await placement;
            }
            expect(rootTracks()).toStrictEqual(beforeRaw);
            expect(projectedTracks()).toStrictEqual(beforeProjected);
            expect(history()).toStrictEqual(beforeHistory);
            if (outcome === 'staging-failure') {
                expect(fixture.notifications).toMatchObject([
                    { message: `Failed to import "${NAME}" — asset registration failed`, level: 'error' },
                ]);
            } else {
                expect(fixture.notifications).toEqual([]);
                if (!staged) {
                    throw new Error('Expected actual staged asset before authority became stale');
                }
                expect(getAssetTransfer()?.promoteStagedAsset(staged.leaseId)).toBe(false);
            }
            fixture.evictUnprotected();
            expect(audioBufferCache.has(BUFFER_ID)).toBe(false);
        }
    );

    it.each(['raw', 'sync'] as const)(
        'refuses a %s placement when a same-ID cache write replaces staged PCM',
        async (mode) => {
            const original = originalPcm();
            cacheAudioBuffer({ bufferId: BUFFER_ID, buffer: original });
            await withProjectAudioStorageLock(async () => undefined);
            fixture.evictUnprotected();
            expect(audioBufferCache.has(BUFFER_ID)).toBe(false);
            const beforeRaw = structuredClone(rootTracks());
            const beforeProjected = structuredClone(projectedTracks());
            const beforeHistory = history();
            const entered = deferred<void>();
            const continueStaging = deferred<void>();
            let staged: Awaited<ReturnType<typeof stageAudioBufferAsset>> | undefined;
            setClipAudioAssetStager(async (buffer, name) => {
                for (let channel = 0; channel < original.numberOfChannels; channel += 1) {
                    expect(buffer.getChannelData(channel)).toStrictEqual(original.getChannelData(channel));
                }
                entered.resolve();
                await continueStaging.promise;
                staged = await stageAudioBufferAsset(buffer, name);
                return staged;
            });
            const replacement = originalPcm();
            replacement.copyToChannel(new Float32Array([0.75, -0.25, 0.875, 0.5, -0.5, 0.125, -0.9375]), 0);
            replacement.copyToChannel(new Float32Array([-0.125, 0.625, -0.75, 0.25, 0.5, -0.375, 0.8125]), 1);
            const timing = parseSampleDragTiming({ mode, sourceBpm: 120 });
            expect(timing?.mode).toBe(mode);
            const placement = placeLibrarySample({
                sample: { timing, id: `user-${BUFFER_ID}`, name: NAME, audioBufferId: BUFFER_ID },
                placement: { trackId: 'target', startBeat: 8 },
                authority: { isCurrent: () => true },
                origin: 'timeline-drop',
                readTempo: () => 120,
            });
            try {
                await Promise.race([
                    entered.promise,
                    placement.then(() => {
                        throw new Error('Placement ended before real asset staging');
                    }),
                ]);
                cacheAudioBuffer({ bufferId: BUFFER_ID, buffer: replacement });
                expect(getCachedAudioBuffer({ bufferId: BUFFER_ID })).toBe(replacement);
            } finally {
                continueStaging.resolve();
                await placement;
            }

            expect(rootTracks()).toStrictEqual(beforeRaw);
            expect(projectedTracks()).toStrictEqual(beforeProjected);
            expect(history()).toStrictEqual(beforeHistory);
            expect(getCachedAudioBuffer({ bufferId: BUFFER_ID })).toBe(replacement);
            expect(fixture.notifications).toMatchObject([{ level: 'error' }]);
            if (!staged) {
                throw new Error('Expected the original PCM to finish staging');
            }
            expect(getAssetTransfer()?.promoteStagedAsset(staged.leaseId)).toBe(false);
            fixture.evictUnprotected();
            expect(audioBufferCache.has(BUFFER_ID)).toBe(false);
        }
    );

    it('releases the staged source when the flat project tempo changes before batch admission', async () => {
        cacheAudioBuffer({ bufferId: BUFFER_ID, buffer: originalPcm() });
        tempoMapStore.set({ changes: [{ id: 'project-tempo', beat: 0, tempo: 100, curve: 'instant' }] });
        flushAutomergeStorageWrites();
        const beforeTracks = structuredClone(rootTracks());
        const beforeHistory = history();
        let staged: Awaited<ReturnType<typeof stageAudioBufferAsset>> | undefined;
        setClipAudioAssetStager(async (buffer, name) => {
            staged = await stageAudioBufferAsset(buffer, name);
            return staged;
        });
        batchAdmission.pressure = () => {
            batchAdmission.pressure = undefined;
            tempoMapStore.set({ changes: [{ id: 'project-tempo', beat: 0, tempo: 125, curve: 'instant' }] });
        };
        const timing = parseSampleDragTiming({ mode: 'sync', sourceBpm: 120 });
        expect(timing?.mode).toBe('sync');
        try {
            await placeLibrarySample({
                sample: { timing, id: BUFFER_ID, name: NAME, audioBufferId: BUFFER_ID },
                placement: { trackId: 'target', startBeat: 8 },
                authority: { isCurrent: () => true },
                origin: 'timeline-drop',
                readTempo: () => 120,
            });
            expect(batchAdmission.actions).toMatchObject([[{ type: 'addClip', payload: { stretchRatio: 100 / 120 } }]]);
            expect(tempoMapStore.value?.changes[0]?.tempo).toBe(125);
            expect(rootTracks()).toEqual(beforeTracks);
            expect(projectedTracks()).toEqual(beforeTracks);
            expect(history()).toEqual(beforeHistory);
            expect(fixture.notifications).toMatchObject([
                {
                    message:
                        'The project tempo changed before placement. Drop the loop again to use the current tempo.',
                    level: 'error',
                },
            ]);
            if (!staged) {
                throw new Error('Expected the source to finish staging before the batch was declined');
            }
            expect(getAssetTransfer()?.promoteStagedAsset(staged.leaseId)).toBe(false);
        } finally {
            tempoMapStore.set({ changes: [] });
            flushAutomergeStorageWrites();
        }
    });

    it('refuses a concurrent same-ID cache fill while the cold stored read is pending', async () => {
        const original = originalPcm();
        cacheAudioBuffer({ bufferId: BUFFER_ID, buffer: original });
        await withProjectAudioStorageLock(async () => undefined);
        fixture.evictUnprotected();
        expect(audioBufferCache.has(BUFFER_ID)).toBe(false);
        const beforeRaw = structuredClone(rootTracks());
        const beforeProjected = structuredClone(projectedTracks());
        const beforeHistory = history();
        let stageCalls = 0;
        setClipAudioAssetStager(async (buffer, name) => {
            stageCalls += 1;
            return stageAudioBufferAsset(buffer, name);
        });
        const readStarted = deferred<void>();
        const finishRead = deferred<void>();
        const { IDBObjectStore: FakeIDBObjectStore } = await import('fake-indexeddb');
        const nativeGet = FakeIDBObjectStore.prototype.get;
        vi.spyOn(FakeIDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, ...args) {
            const request = nativeGet.apply(this, args);
            if (this.name !== 'buffers' || this.transaction.mode !== 'readonly' || args[0] !== BUFFER_ID) {
                return request;
            }
            let success: ((this: IDBRequest, event: Event) => unknown) | null = null;
            Object.defineProperty(request, 'onsuccess', {
                configurable: true,
                get: () => (event: Event) => {
                    readStarted.resolve();
                    void finishRead.promise.then(() => success?.call(request, event));
                },
                set: (callback) => {
                    success = callback;
                },
            });
            return request;
        });
        const replacement = originalPcm();
        const placement = placeLibrarySample({
            sample: { id: `user-${BUFFER_ID}`, name: NAME, audioBufferId: BUFFER_ID },
            placement: { trackId: 'target', startBeat: 8 },
            authority: { isCurrent: () => true },
            origin: 'timeline-drop',
            readTempo: () => 120,
        });
        try {
            await Promise.race([
                readStarted.promise,
                placement.then(() => {
                    throw new Error('Placement ended before its stored PCM read completed');
                }),
            ]);
            cacheAudioBuffer({ bufferId: BUFFER_ID, buffer: replacement });
            expect(getCachedAudioBuffer({ bufferId: BUFFER_ID })).toBe(replacement);
        } finally {
            finishRead.resolve();
            await placement;
        }

        expect(stageCalls).toBe(0);
        expect(rootTracks()).toStrictEqual(beforeRaw);
        expect(projectedTracks()).toStrictEqual(beforeProjected);
        expect(history()).toStrictEqual(beforeHistory);
        expect(getCachedAudioBuffer({ bufferId: BUFFER_ID })).toBe(replacement);
        expect(fixture.notifications).toMatchObject([{ level: 'error' }]);
    });
});
