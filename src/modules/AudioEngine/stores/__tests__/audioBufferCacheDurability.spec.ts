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
    type StoredAudioBuffer,
    type StoredBufferMeta,
    type StoredRecoveryRecord,
} from './fakeAudioBufferIndexedDb';
import {
    createAudioBuffer,
    createTestContext,
    installTestAudioBufferConstructor,
} from './preparedAudioBufferTestSupport';

let audioBufferCache: typeof import('../audioBufferCache').audioBufferCache;
let garbageCollectCachedAudioBuffersBySize: typeof import('../../useCases/garbageCollectCachedAudioBuffersBySize').garbageCollectCachedAudioBuffersBySize;
let clearRuntimeAudioBufferCache: typeof import('../audioBufferCache').clearRuntimeAudioBufferCache;
let setDurableAudioBufferOwnershipProvider: typeof import('../durableAudioBufferOwnership').setDurableAudioBufferOwnershipProvider;
let withProjectAudioStorageLock: typeof import('#/infra/storage/withProjectAudioStorageLock').withProjectAudioStorageLock;

const CURRENT_STORES = [
    BUFFER_STORE,
    META_STORE,
    RECOVERY_STORE,
    CHECKPOINT_RETENTION_STORE,
    CHECKPOINT_AUDIO_VERSION_STORE,
    CHECKPOINT_AUDIO_VERSION_META_STORE,
] as const;

function makeBuffer(values: readonly number[]): AudioBuffer {
    const buffer = createAudioBuffer({ length: values.length, sampleRate: 48_000 });
    buffer.getChannelData(0).set(values);
    return buffer;
}

function makeStoredBuffer(values: readonly number[]): StoredAudioBuffer {
    return {
        sampleRate: 48_000,
        numberOfChannels: 1,
        channelData: [new Float32Array(values)],
        lastAccessed: 100,
        sizeInBytes: values.length * Float32Array.BYTES_PER_ELEMENT,
    };
}

function makeMetadata(values: readonly number[], freezeProjectId?: number): StoredBufferMeta {
    const metadata: StoredBufferMeta = {
        lastAccessed: 100,
        sizeInBytes: values.length * Float32Array.BYTES_PER_ELEMENT,
    };
    if (freezeProjectId !== undefined) {
        metadata.freezeProjectId = freezeProjectId;
    }
    return metadata;
}

function seedOrdinaryBuffer(
    controls: FakeAudioIndexedDbControls,
    id: string,
    values: readonly number[],
    freezeProjectId?: number
): void {
    controls.committed.set(id, makeStoredBuffer(values));
    controls.committedMeta.set(id, {
        ...makeMetadata(values, freezeProjectId),
        persistenceRevision: `${id}-persistence`,
    });
}

function makeRecovery(id: string, revision: string, values: readonly number[]): StoredRecoveryRecord {
    return {
        data: makeStoredBuffer(values),
        id,
        metadata: {
            ...makeMetadata(values),
            preparedOwner: {
                schemaVersion: 1,
                leaseId: `${id}-lease`,
                persistenceRevision: `${id}-persistence`,
                status: 'project-owned',
            },
        },
        operation: 'reclamation',
        revision,
        schemaVersion: 1,
        stagedAtMs: 100,
    };
}

function testContext(): BaseAudioContext {
    return createTestContext(
        vi.fn((_numberOfChannels: number, length: number, sampleRate: number) =>
            createAudioBuffer({ length, sampleRate })
        )
    );
}

async function waitForPendingWrite(controls: FakeAudioIndexedDbControls): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt++) {
        if (controls.pendingWriteSettlementCount() > 0) {
            return;
        }
        await flushIndexedDbTasks(1);
    }
    throw new Error('Expected a pending audio write settlement');
}

async function settlePromiseWithWrites<Result>(
    promise: Promise<Result>,
    controls: FakeAudioIndexedDbControls
): Promise<Result> {
    let settled = false;
    void promise.finally(() => {
        settled = true;
    });
    for (let attempt = 0; attempt < 100 && !settled; attempt++) {
        if (controls.pendingWriteSettlementCount() > 0) {
            controls.releaseNextWriteSettlement();
        }
        await flushIndexedDbTasks(1);
    }
    if (!settled) {
        throw new Error('Expected the audio operation to settle');
    }
    return promise;
}

async function expectDurableReceipt(ids: readonly string[]) {
    const result = await audioBufferCache.ensureDurable(ids);
    expect(result.status).toBe('durable');
    if (result.status !== 'durable') {
        throw new Error(`Expected durable receipt, received ${result.status}`);
    }
    return result;
}

beforeEach(async () => {
    vi.resetModules();
    vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
    installTestAudioBufferConstructor();
    [
        { audioBufferCache, clearRuntimeAudioBufferCache },
        { setDurableAudioBufferOwnershipProvider },
        { withProjectAudioStorageLock },
    ] = await Promise.all([
        import('../audioBufferCache'),
        import('../durableAudioBufferOwnership'),
        import('#/infra/storage/withProjectAudioStorageLock'),
    ]);
    ({ garbageCollectCachedAudioBuffersBySize } =
        await import('../../useCases/garbageCollectCachedAudioBuffersBySize'));
    const references = await import('../liveAudioBufferReferences');
    setDurableAudioBufferOwnershipProvider(() => Promise.resolve([]));
    references.setLiveAudioBufferReferenceReader(() => []);
    references.setHistoryAudioBufferReferenceReader(() => []);
});

afterEach(() => {
    clearRuntimeAudioBufferCache();
    vi.unstubAllGlobals();
});

describe('audio buffer save durability', () => {
    it('issues a current receipt for an empty snapshot without opening the audio database', async () => {
        const controls = installFakeAudioIndexedDb({ blockOpens: 'forever' });

        const receipt = await expectDurableReceipt([]);

        expect(controls.openRequestCount()).toBe(0);
        expect(receipt.isCurrent()).toBe(true);
        receipt.release();
    });

    it('does not report durability before an ordinary transaction commits', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        controls.pauseWriteSettlements();
        audioBufferCache.set('pending-buffer', makeBuffer([0.25]));

        const durability = audioBufferCache.ensureDurable(['pending-buffer']);
        let settled = false;
        void durability.then(() => {
            settled = true;
        });
        await waitForPendingWrite(controls);
        await flushIndexedDbTasks(2);

        expect(settled).toBe(false);
        controls.releaseNextWriteSettlement();
        const receipt = await durability;
        expect(receipt.status).toBe('durable');
        if (receipt.status === 'durable') {
            receipt.release();
        }
    });

    it('protects every required row while an admitted ordinary write is still settling', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        seedOrdinaryBuffer(controls, 'inactive-arrangement-buffer', [0.5]);
        expect(audioBufferCache.has('inactive-arrangement-buffer')).toBe(false);
        controls.pauseWriteSettlements();
        audioBufferCache.set('pending-buffer', makeBuffer([0.25]));
        const durability = audioBufferCache.ensureDurable(['inactive-arrangement-buffer', 'pending-buffer']);
        await waitForPendingWrite(controls);

        const collection = garbageCollectCachedAudioBuffersBySize({ maxSizeBytes: 0 });
        let collectionSettled = false;
        void collection.then(() => {
            collectionSettled = true;
        });
        await flushIndexedDbTasks(2);
        expect(controls.writeTransactionCount()).toBe(1);
        expect(collectionSettled).toBe(false);
        controls.releaseNextWriteSettlement();
        const [deleted, result] = await settlePromiseWithWrites(Promise.all([collection, durability]), controls);

        expect(deleted).toBe(0);
        expect(controls.committed.has('inactive-arrangement-buffer')).toBe(true);
        expect(result.status).toBe('durable');
        if (result.status === 'durable') {
            result.release();
        }
    });

    it('keeps shared PCM protected when an older overlapping save releases its receipt', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        const sharedId = 'shared-save-buffer';
        const firstOnlyId = 'first-save-buffer';
        const secondOnlyId = 'second-save-buffer';
        const sharedSamples = [0.125, -0.5, 0.75];
        seedOrdinaryBuffer(controls, sharedId, sharedSamples);
        seedOrdinaryBuffer(controls, firstOnlyId, [-0.25]);
        const firstReceipt = await expectDurableReceipt([sharedId, firstOnlyId]);
        expect(firstReceipt.isCurrent()).toBe(true);

        controls.pauseWriteSettlements();
        audioBufferCache.set(secondOnlyId, makeBuffer([0.5, -0.125]));
        const secondSave = expectDurableReceipt([sharedId, secondOnlyId]);
        await waitForPendingWrite(controls);
        expect(controls.committed.has(secondOnlyId)).toBe(false);
        expect(firstReceipt.isCurrent()).toBe(true);
        controls.releaseNextWriteSettlement();
        const secondReceipt = await secondSave;
        expect(firstReceipt.isCurrent()).toBe(false);
        expect(secondReceipt.isCurrent()).toBe(true);

        firstReceipt.release();
        const collect = () =>
            settlePromiseWithWrites(garbageCollectCachedAudioBuffersBySize({ maxSizeBytes: 0 }), controls);
        await expect(collect()).resolves.toBe(1);
        expect(controls.committed.has(firstOnlyId)).toBe(false);
        expect(controls.committedMeta.has(firstOnlyId)).toBe(false);
        expect(controls.committed.get(sharedId)).toEqual(makeStoredBuffer(sharedSamples));
        expect(controls.committedMeta.get(sharedId)).toEqual({
            ...makeMetadata(sharedSamples),
            persistenceRevision: `${sharedId}-persistence`,
        });
        expect(Array.from(controls.committed.get(secondOnlyId)?.channelData[0] ?? [])).toEqual([0.5, -0.125]);
        expect(secondReceipt.isCurrent()).toBe(true);

        secondReceipt.release();
        await expect(collect()).resolves.toBe(2);
        expect(controls.committed.size).toBe(0);
        expect(controls.committedMeta.size).toBe(0);
    });

    it('protects a required finalized recovery while an admitted ordinary write is still settling', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        const recoveryId = 'required-finalized-recovery';
        const peerId = 'unrelated-finalized-recovery';
        const pendingId = 'pending-ordinary-buffer';
        controls.committedRecovery.set(recoveryId, makeRecovery(recoveryId, 'recovery-required', [0.6]));
        controls.committedRecovery.set(peerId, makeRecovery(peerId, 'recovery-peer', [0.9]));
        controls.pauseWriteSettlements();
        audioBufferCache.set(pendingId, makeBuffer([0.25]));
        const durability = audioBufferCache.ensureDurable([recoveryId, pendingId]);
        await waitForPendingWrite(controls);

        const collection = garbageCollectCachedAudioBuffersBySize({ maxSizeBytes: 0 });
        let collectionSettled = false;
        void collection.then(() => {
            collectionSettled = true;
        });
        await flushIndexedDbTasks(2);
        expect(controls.pendingWriteSettlementCount()).toBe(1);
        expect(collectionSettled).toBe(false);
        controls.releaseNextWriteSettlement();
        const [deleted, result] = await settlePromiseWithWrites(Promise.all([collection, durability]), controls);
        const recoveredPcm = Array.from(controls.committed.get(recoveryId)?.channelData[0] ?? []);

        expect(deleted).toBe(1);
        expect(controls.committedRecovery.has(peerId)).toBe(false);
        expect(controls.committedRecovery.has(recoveryId)).toBe(false);
        expect(recoveredPcm).toEqual([Math.fround(0.6)]);
        expect(result.status).toBe('durable');
        if (result.status === 'durable') {
            result.release();
        }
    });

    it('fails the admitted barrier when its pending ordinary attempt aborts and retries only on a later barrier', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        seedOrdinaryBuffer(controls, 'released-after-failure', [0.5]);
        controls.pauseWriteSettlements();
        controls.abortNextWrite();
        audioBufferCache.set('pending-failure', makeBuffer([0.25]));
        const durability = audioBufferCache.ensureDurable(['released-after-failure', 'pending-failure']);
        await waitForPendingWrite(controls);

        controls.releaseNextWriteSettlement();

        await expect(durability).resolves.toEqual({
            status: 'failed',
            failedIds: ['pending-failure'],
        });
        expect(controls.writeTransactionCount()).toBe(1);

        const collectedAfterFailure = await settlePromiseWithWrites(
            garbageCollectCachedAudioBuffersBySize({ maxSizeBytes: 0 }),
            controls
        );
        expect(collectedAfterFailure).toBe(1);
        expect(controls.committed.has('released-after-failure')).toBe(false);

        const retry = audioBufferCache.ensureDurable(['pending-failure']);
        const receipt = await settlePromiseWithWrites(retry, controls);
        expect(receipt.status).toBe('durable');
        if (receipt.status === 'durable') {
            receipt.release();
        }
        expect(controls.writeTransactionCount()).toBe(4);
    });

    it('retains an exact failed source after LRU eviction, retries it once, and restores its samples', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        const values = [0.125, -0.5, 0.75];
        controls.abortWritesTo(BUFFER_STORE);
        audioBufferCache.set('failed-buffer', makeBuffer(values));
        await flushIndexedDbTasks();

        expect(controls.committed.has('failed-buffer')).toBe(false);
        expect(audioBufferCache.get('failed-buffer')?.getChannelData(0)).toEqual(new Float32Array(values));

        controls.allowWrites();
        for (let index = 0; index < 64; index++) {
            audioBufferCache.set(`filler-${index}`, makeBuffer([index / 64]));
        }
        await vi.waitFor(() => expect(controls.committed.size).toBe(64));
        expect(audioBufferCache.has('failed-buffer')).toBe(false);
        const receipt = await expectDurableReceipt(['failed-buffer']);
        receipt.release();

        expect(Array.from(controls.committed.get('failed-buffer')?.channelData[0] ?? [])).toEqual(values);
        clearRuntimeAudioBufferCache();
        await audioBufferCache.restoreFromIdb({ context: testContext(), ids: ['failed-buffer'] });
        expect(audioBufferCache.get('failed-buffer')?.getChannelData(0)).toEqual(new Float32Array(values));
    });

    it('retains an exact failed ordinary source across a project replacement that keeps its decoded buffer', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        seedOrdinaryBuffer(controls, 'retained-failed-buffer', [0.2]);
        controls.abortWritesTo(BUFFER_STORE);
        audioBufferCache.set('retained-failed-buffer', makeBuffer([0.8]));
        await flushIndexedDbTasks();

        controls.allowWrites();
        clearRuntimeAudioBufferCache({ retainedIds: ['retained-failed-buffer'] });
        expect(audioBufferCache.get('retained-failed-buffer')?.getChannelData(0)[0]).toBeCloseTo(0.8);

        const receipt = await expectDurableReceipt(['retained-failed-buffer']);
        receipt.release();
        clearRuntimeAudioBufferCache();
        await audioBufferCache.restoreFromIdb({ context: testContext(), ids: ['retained-failed-buffer'] });
        expect(audioBufferCache.get('retained-failed-buffer')?.getChannelData(0)[0]).toBeCloseTo(0.8);
    });

    it('carries a retained pending failure into the admitted barrier and retries only on a later barrier', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        seedOrdinaryBuffer(controls, 'retained-pending-failure', [0.2]);
        controls.pauseWriteSettlements();
        controls.abortNextWrite();
        audioBufferCache.set('retained-pending-failure', makeBuffer([0.8]));
        await waitForPendingWrite(controls);

        clearRuntimeAudioBufferCache({ retainedIds: ['retained-pending-failure'] });
        const firstBarrier = audioBufferCache.ensureDurable(['retained-pending-failure']);
        controls.releaseNextWriteSettlement();

        await expect(firstBarrier).resolves.toEqual({
            status: 'failed',
            failedIds: ['retained-pending-failure'],
        });
        expect(controls.committed.get('retained-pending-failure')?.channelData[0]?.[0]).toBeCloseTo(0.2);

        const retry = audioBufferCache.ensureDurable(['retained-pending-failure']);
        const receipt = await settlePromiseWithWrites(retry, controls);
        expect(receipt.status).toBe('durable');
        if (receipt.status === 'durable') {
            receipt.release();
        }
        clearRuntimeAudioBufferCache();
        await audioBufferCache.restoreFromIdb({ context: testContext(), ids: ['retained-pending-failure'] });
        expect(audioBufferCache.get('retained-pending-failure')?.getChannelData(0)[0]).toBeCloseTo(0.8);
    });

    it('carries a retained pending success into the admitted barrier', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        controls.pauseWriteSettlements();
        audioBufferCache.set('retained-pending-success', makeBuffer([0.8]));
        await waitForPendingWrite(controls);

        clearRuntimeAudioBufferCache({ retainedIds: ['retained-pending-success'] });
        const durability = audioBufferCache.ensureDurable(['retained-pending-success']);
        controls.releaseNextWriteSettlement();

        const receipt = await durability;
        expect(receipt.status).toBe('durable');
        if (receipt.status === 'durable') {
            receipt.release();
        }
        expect(controls.writeTransactionCount()).toBe(1);
    });

    it('does not retain a failed source whose decoded buffer is discarded by the project replacement', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        seedOrdinaryBuffer(controls, 'discarded-failed-buffer', [0.2]);
        controls.abortWritesTo(BUFFER_STORE);
        audioBufferCache.set('discarded-failed-buffer', makeBuffer([0.8]));
        await flushIndexedDbTasks();

        controls.allowWrites();
        clearRuntimeAudioBufferCache({ retainedIds: ['different-buffer'] });
        const writeCountBeforeBarrier = controls.writeTransactionCount();
        const receipt = await expectDurableReceipt(['discarded-failed-buffer']);

        expect(controls.writeTransactionCount()).toBe(writeCountBeforeBarrier);
        expect(audioBufferCache.has('discarded-failed-buffer')).toBe(false);
        receipt.release();
        await audioBufferCache.restoreFromIdb({ context: testContext(), ids: ['discarded-failed-buffer'] });
        expect(audioBufferCache.get('discarded-failed-buffer')?.getChannelData(0)[0]).toBeCloseTo(0.2);
    });

    it('retains an ordinary failed source when a stale prepared discard is rejected', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        seedOrdinaryBuffer(controls, 'rejected-discard', [0.2]);
        controls.abortWritesTo(BUFFER_STORE);
        audioBufferCache.set('rejected-discard', makeBuffer([0.8]));
        await flushIndexedDbTasks();

        controls.allowWrites();
        await expect(
            audioBufferCache.releasePreparedBuffer({
                id: 'rejected-discard',
                leaseId: 'stale-lease',
                disposition: 'discard',
            })
        ).resolves.toEqual({ status: 'mismatched' });

        const receipt = await expectDurableReceipt(['rejected-discard']);
        receipt.release();
        clearRuntimeAudioBufferCache();
        await audioBufferCache.restoreFromIdb({ context: testContext(), ids: ['rejected-discard'] });
        expect(audioBufferCache.get('rejected-discard')?.getChannelData(0)[0]).toBeCloseTo(0.8);
    });

    it('retains an LRU-evicted ordinary failed source when prepared persistence rejects its ID', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        seedOrdinaryBuffer(controls, 'rejected-persistence', [0.2]);
        controls.abortWritesTo(BUFFER_STORE);
        audioBufferCache.set('rejected-persistence', makeBuffer([0.8]));
        await flushIndexedDbTasks();

        controls.allowWrites();
        for (let index = 0; index < 64; index++) {
            audioBufferCache.set(`rejected-persistence-filler-${index}`, makeBuffer([index / 64]));
        }
        await vi.waitFor(() => expect(controls.committed.size).toBe(65));
        expect(audioBufferCache.has('rejected-persistence')).toBe(false);

        await expect(
            audioBufferCache.persistPreparedBuffer({
                id: 'rejected-persistence',
                buffer: makeBuffer([0.6]),
                leaseId: 'different-lease',
            })
        ).resolves.toEqual({
            status: 'failed',
            reason: 'Prepared audio buffer ID is already occupied.',
        });

        const receipt = await expectDurableReceipt(['rejected-persistence']);
        receipt.release();
        clearRuntimeAudioBufferCache();
        await audioBufferCache.restoreFromIdb({ context: testContext(), ids: ['rejected-persistence'] });
        expect(audioBufferCache.get('rejected-persistence')?.getChannelData(0)[0]).toBeCloseTo(0.8);
    });

    it('lets accepted prepared persistence replace an LRU-evicted ordinary failed source', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        controls.abortWritesTo(BUFFER_STORE);
        audioBufferCache.set('accepted-persistence', makeBuffer([0.8]));
        await flushIndexedDbTasks();

        controls.allowWrites();
        for (let index = 0; index < 64; index++) {
            audioBufferCache.set(`accepted-persistence-filler-${index}`, makeBuffer([index / 64]));
        }
        await vi.waitFor(() => expect(controls.committed.size).toBe(64));
        expect(audioBufferCache.has('accepted-persistence')).toBe(false);

        const persistence = await audioBufferCache.persistPreparedBuffer({
            id: 'accepted-persistence',
            buffer: makeBuffer([0.6]),
            leaseId: 'accepted-persistence-lease',
        });
        expect(persistence).toEqual({
            status: 'persisted',
            bufferId: 'accepted-persistence',
            leaseId: 'accepted-persistence-lease',
        });
        await expect(
            audioBufferCache.releasePreparedBuffer({
                id: 'accepted-persistence',
                leaseId: 'accepted-persistence-lease',
                disposition: 'project-owned',
            })
        ).resolves.toEqual({ status: 'released', disposition: 'project-owned' });

        const receipt = await expectDurableReceipt(['accepted-persistence']);
        receipt.release();
        clearRuntimeAudioBufferCache();
        await audioBufferCache.restoreFromIdb({ context: testContext(), ids: ['accepted-persistence'] });
        expect(audioBufferCache.get('accepted-persistence')?.getChannelData(0)[0]).toBeCloseTo(0.6);
    });

    it('refuses to discard an older prepared row over a retained ordinary source candidate', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        await audioBufferCache.persistPreparedBuffer({
            id: 'accepted-discard',
            buffer: makeBuffer([0.6]),
            leaseId: 'accepted-discard-lease',
        });
        controls.abortWritesTo(BUFFER_STORE);
        audioBufferCache.set('accepted-discard', makeBuffer([0.8]));
        await flushIndexedDbTasks();

        controls.allowWrites();
        for (let index = 0; index < 64; index++) {
            audioBufferCache.set(`accepted-discard-filler-${index}`, makeBuffer([index / 64]));
        }
        await vi.waitFor(() => expect(controls.committed.size).toBe(65));
        expect(audioBufferCache.has('accepted-discard')).toBe(false);

        const retainedPreparedPcm = controls.committed.get('accepted-discard');
        const retainedPreparedMetadata = controls.committedMeta.get('accepted-discard');
        const retainedRecovery = [...controls.committedRecovery];
        controls.resetByteCounters();

        await expect(
            audioBufferCache.releasePreparedBuffer({
                id: 'accepted-discard',
                leaseId: 'accepted-discard-lease',
                disposition: 'discard',
            })
        ).resolves.toEqual({ status: 'mismatched' });
        expect(controls.bytesWritten()).toBe(0);
        expect(controls.committed.get('accepted-discard')).toEqual(retainedPreparedPcm);
        expect(controls.committedMeta.get('accepted-discard')).toEqual(retainedPreparedMetadata);
        expect([...controls.committedRecovery]).toEqual(retainedRecovery);

        const receipt = await expectDurableReceipt(['accepted-discard']);
        expect(controls.committed.get('accepted-discard')?.channelData[0]?.[0]).toBeCloseTo(0.8);
        expect(controls.committedMeta.get('accepted-discard')?.preparedOwner).toBeUndefined();
        receipt.release();

        clearRuntimeAudioBufferCache();
        await audioBufferCache.restoreFromIdb({ context: testContext(), ids: ['accepted-discard'] });
        expect(audioBufferCache.get('accepted-discard')?.getChannelData(0)[0]).toBeCloseTo(0.8);
    });

    it('accepts a valid current-format durable row when its decoded runtime buffer is absent', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        seedOrdinaryBuffer(controls, 'runtime-absent', [0.4]);

        const receipt = await expectDurableReceipt(['runtime-absent']);

        expect(audioBufferCache.has('runtime-absent')).toBe(false);
        expect(controls.writeTransactionCount()).toBe(0);
        receipt.release();
    });

    it.each(['missing', 'malformed', 'dual'] as const)(
        'rejects a structurally valid PCM pair with %s persistent identity',
        async (invalidity) => {
            const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
            seedOrdinaryBuffer(controls, 'invalid-persistent-identity', [0.4]);
            const metadata = controls.committedMeta.get('invalid-persistent-identity')!;
            if (invalidity === 'missing') {
                delete metadata.persistenceRevision;
            } else if (invalidity === 'malformed') {
                metadata.persistenceRevision = '   ';
            } else {
                metadata.preparedOwner = {
                    schemaVersion: 1,
                    leaseId: 'invalid-persistent-identity-lease',
                    persistenceRevision: 'prepared-revision',
                    status: 'project-owned',
                };
            }

            await expect(audioBufferCache.ensureDurable(['invalid-persistent-identity'])).resolves.toEqual({
                status: 'failed',
                failedIds: ['invalid-persistent-identity'],
            });
        }
    );

    it('keeps hydrated unversioned PCM unauthenticated', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        seedOrdinaryBuffer(controls, 'hydrated-unversioned', [0.4]);
        delete controls.committedMeta.get('hydrated-unversioned')?.persistenceRevision;

        await expect(
            audioBufferCache.restoreFromIdb({ context: testContext(), ids: ['hydrated-unversioned'] })
        ).resolves.toBe(1);
        expect(audioBufferCache.get('hydrated-unversioned')?.getChannelData(0)[0]).toBeCloseTo(0.4);
        await expect(audioBufferCache.ensureDurable(['hydrated-unversioned'])).resolves.toEqual({
            status: 'failed',
            failedIds: ['hydrated-unversioned'],
        });
    });

    it('commits distinct persistent identities for ordinary and imported sources', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        audioBufferCache.set('ordinary-identity-a', makeBuffer([0.1]));
        audioBufferCache.set('ordinary-identity-b', makeBuffer([0.2]));
        await vi.waitFor(() => expect(controls.committedMeta.size).toBe(2));

        const imported = audioBufferCache.importBuffers({
            buffers: {},
            decodedBuffers: {
                'imported-identity-a': makeBuffer([0.3]),
                'imported-identity-b': makeBuffer([0.4]),
            },
            context: testContext(),
        });
        if (!imported) {
            throw new Error('Expected a valid imported audio candidate');
        }
        expect(imported.publish()).toBe(2);
        await expect(imported.persist()).resolves.toBe(true);

        const revisions = [
            'ordinary-identity-a',
            'ordinary-identity-b',
            'imported-identity-a',
            'imported-identity-b',
        ].map((id) => controls.committedMeta.get(id)?.persistenceRevision);
        expect(revisions).toEqual(revisions.map(() => expect.any(String)));
        expect(new Set(revisions).size).toBe(revisions.length);
    });

    it.each(['missing PCM', 'malformed PCM', 'invalid ownership'] as const)(
        'rejects current-format required audio with %s',
        async (invalidity) => {
            const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
            if (invalidity !== 'missing PCM') {
                seedOrdinaryBuffer(controls, 'invalid-buffer', [0.4]);
            }
            if (invalidity === 'malformed PCM') {
                controls.committed.set('invalid-buffer', {
                    ...makeStoredBuffer([0.4]),
                    sizeInBytes: 8,
                });
            }
            if (invalidity === 'invalid ownership') {
                controls.committedMeta.set('invalid-buffer', {
                    ...makeMetadata([0.4]),
                    preparedOwner: {
                        schemaVersion: 1,
                        leaseId: '',
                        status: 'project-owned',
                    },
                });
            }

            await expect(audioBufferCache.ensureDurable(['invalid-buffer'])).resolves.toEqual({
                status: 'failed',
                failedIds: ['invalid-buffer'],
            });
        }
    );

    it.each(['replacement', 'removal', 'project transition'] as const)(
        'invalidates a held receipt synchronously on same-ID %s',
        async (superseder) => {
            const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
            seedOrdinaryBuffer(controls, 'held-receipt', [0.2]);
            const receipt = await expectDurableReceipt(['held-receipt']);

            if (superseder === 'replacement') {
                audioBufferCache.set('held-receipt', makeBuffer([0.8]));
            } else if (superseder === 'removal') {
                audioBufferCache.remove('held-receipt');
            } else {
                clearRuntimeAudioBufferCache();
            }

            expect(receipt.isCurrent()).toBe(false);
            receipt.release();
            await flushIndexedDbTasks();
            expect(receipt.isCurrent()).toBe(false);
        }
    );

    it('invalidates an old receipt when a project transition retains its decoded source', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        audioBufferCache.set('retained-receipt', makeBuffer([0.8]));
        await vi.waitFor(() => expect(controls.committed.has('retained-receipt')).toBe(true));
        const receipt = await expectDurableReceipt(['retained-receipt']);

        clearRuntimeAudioBufferCache({ retainedIds: ['retained-receipt'] });

        expect(receipt.isCurrent()).toBe(false);
        expect(audioBufferCache.get('retained-receipt')?.getChannelData(0)[0]).toBeCloseTo(0.8);
        receipt.release();
    });

    it('invalidates a held receipt when an imported buffer publishes the same ID', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        seedOrdinaryBuffer(controls, 'imported-replacement', [0.2]);
        const receipt = await expectDurableReceipt(['imported-replacement']);
        const imported = audioBufferCache.importBuffers({
            buffers: {},
            decodedBuffers: { 'imported-replacement': makeBuffer([0.8]) },
            context: testContext(),
        });
        if (!imported) {
            throw new Error('Expected a valid imported audio candidate');
        }

        expect(imported.publish()).toBe(1);
        expect(receipt.isCurrent()).toBe(false);
        receipt.release();
    });

    it('joins concurrent import persistence, rolls back an aborted batch, and retries directly', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        const replacementId = 'concurrent-import-replacement';
        const newId = 'concurrent-import-new';
        const replacementSamples = [0.125, -0.5, 0.75];
        const newSamples = [-0.25, 0.375];
        seedOrdinaryBuffer(controls, replacementId, [0.5]);
        const previousData = controls.committed.get(replacementId);
        const previousMetadata = controls.committedMeta.get(replacementId);
        const imported = audioBufferCache.importBuffers({
            buffers: {},
            decodedBuffers: {
                [replacementId]: makeBuffer(replacementSamples),
                [newId]: makeBuffer(newSamples),
            },
            context: testContext(),
        });
        if (!imported) {
            throw new Error('Expected a valid imported audio candidate');
        }
        expect(imported.publish()).toBe(2);
        controls.pauseWriteSettlements();
        controls.abortNextWrite();
        const first = imported.persist();
        await waitForPendingWrite(controls);
        const second = imported.persist();
        expect(controls.writeTransactionCount()).toBe(1);
        expect(controls.pendingWriteSettlementCount()).toBe(1);

        controls.releaseNextWriteSettlement();
        await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
        expect(controls.committed.get(replacementId)).toEqual(previousData);
        expect(controls.committedMeta.get(replacementId)).toEqual(previousMetadata);
        expect(controls.committed.has(newId)).toBe(false);
        expect(controls.committedMeta.has(newId)).toBe(false);

        const retry = imported.persist();
        await waitForPendingWrite(controls);
        const joinedRetry = imported.persist();
        expect(controls.writeTransactionCount()).toBe(2);
        expect(controls.pendingWriteSettlementCount()).toBe(1);
        controls.releaseNextWriteSettlement();
        await expect(Promise.all([retry, joinedRetry])).resolves.toEqual([true, true]);
        await expect(imported.persist()).resolves.toBe(true);
        expect(controls.writeTransactionCount()).toBe(2);
        clearRuntimeAudioBufferCache();
        await expect(
            audioBufferCache.restoreFromIdb({ context: testContext(), ids: [replacementId, newId] })
        ).resolves.toBe(2);
        expect(audioBufferCache.get(replacementId)?.getChannelData(0)).toEqual(new Float32Array(replacementSamples));
        expect(audioBufferCache.get(newId)?.getChannelData(0)).toEqual(new Float32Array(newSamples));
    });

    it('observes a failed import batch, then retries exact resident and nonresident sources on a later barrier', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        seedOrdinaryBuffer(controls, 'imported-replacement', [0.2]);
        const imported = audioBufferCache.importBuffers({
            buffers: {},
            cacheIds: ['imported-replacement'],
            decodedBuffers: {
                'imported-replacement': makeBuffer([0.8]),
                'inactive-import': makeBuffer([0.6]),
            },
            context: testContext(),
        });
        if (!imported) {
            throw new Error('Expected a valid imported audio candidate');
        }
        expect(imported.publish()).toBe(1);
        expect(audioBufferCache.has('inactive-import')).toBe(false);
        controls.pauseWriteSettlements();
        controls.abortNextWrite();
        const persistence = imported.persist();
        const firstBarrier = audioBufferCache.ensureDurable(['imported-replacement', 'inactive-import']);
        await waitForPendingWrite(controls);
        controls.releaseNextWriteSettlement();

        await expect(persistence).resolves.toBe(false);
        await expect(firstBarrier).resolves.toEqual({
            status: 'failed',
            failedIds: ['imported-replacement', 'inactive-import'],
        });
        expect(audioBufferCache.get('imported-replacement')?.getChannelData(0)[0]).toBeCloseTo(0.8);

        const retry = audioBufferCache.ensureDurable(['imported-replacement', 'inactive-import']);
        const receipt = await settlePromiseWithWrites(retry, controls);
        expect(receipt.status).toBe('durable');
        if (receipt.status !== 'durable') {
            return;
        }

        clearRuntimeAudioBufferCache();
        await audioBufferCache.restoreFromIdb({
            context: testContext(),
            ids: ['imported-replacement', 'inactive-import'],
        });
        expect(audioBufferCache.get('imported-replacement')?.getChannelData(0)[0]).toBeCloseTo(0.8);
        expect(audioBufferCache.get('inactive-import')?.getChannelData(0)[0]).toBeCloseTo(0.6);
        receipt.release();
    });

    it('rebinds a retained imported source when a metadata-only project replaces its import candidate', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        seedOrdinaryBuffer(controls, 'retained-import', [0.2]);
        const imported = audioBufferCache.importBuffers({
            buffers: {},
            cacheIds: ['retained-import'],
            decodedBuffers: { 'retained-import': makeBuffer([0.8]) },
            context: testContext(),
        });
        if (!imported) {
            throw new Error('Expected a valid imported audio candidate');
        }
        expect(imported.publish()).toBe(1);
        controls.abortWritesTo(BUFFER_STORE);
        await expect(imported.persist()).resolves.toBe(false);

        controls.allowWrites();
        const metadataOnly = audioBufferCache.importBuffers({
            buffers: {},
            cacheIds: ['retained-import'],
            context: testContext(),
        });
        if (!metadataOnly) {
            throw new Error('Expected a valid metadata-only import candidate');
        }
        clearRuntimeAudioBufferCache({ retainedIds: ['retained-import'] });
        expect(metadataOnly.publish()).toBe(0);

        const receipt = await expectDurableReceipt(['retained-import']);
        receipt.release();
        clearRuntimeAudioBufferCache();
        await audioBufferCache.restoreFromIdb({ context: testContext(), ids: ['retained-import'] });
        expect(audioBufferCache.get('retained-import')?.getChannelData(0)[0]).toBeCloseTo(0.8);
    });

    it('observes a retained pending import failure after candidate replacement, then retries its exact source', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        seedOrdinaryBuffer(controls, 'retained-pending-import', [0.2]);
        const imported = audioBufferCache.importBuffers({
            buffers: {},
            cacheIds: ['retained-pending-import'],
            decodedBuffers: { 'retained-pending-import': makeBuffer([0.8]) },
            context: testContext(),
        });
        if (!imported) {
            throw new Error('Expected a valid imported audio candidate');
        }
        expect(imported.publish()).toBe(1);
        controls.pauseWriteSettlements();
        const importPersistence = imported.persist();
        await waitForPendingWrite(controls);

        const metadataOnly = audioBufferCache.importBuffers({
            buffers: {},
            cacheIds: ['retained-pending-import'],
            context: testContext(),
        });
        if (!metadataOnly) {
            throw new Error('Expected a valid metadata-only import candidate');
        }
        clearRuntimeAudioBufferCache({ retainedIds: ['retained-pending-import'] });
        expect(metadataOnly.publish()).toBe(0);
        const firstBarrier = audioBufferCache.ensureDurable(['retained-pending-import']);
        controls.releaseNextWriteSettlement();

        await expect(importPersistence).resolves.toBe(false);
        await expect(firstBarrier).resolves.toEqual({
            status: 'failed',
            failedIds: ['retained-pending-import'],
        });
        expect(controls.writeTransactionCount()).toBe(1);

        const retry = audioBufferCache.ensureDurable(['retained-pending-import']);
        const receipt = await settlePromiseWithWrites(retry, controls);
        expect(receipt.status).toBe('durable');
        if (receipt.status === 'durable') {
            receipt.release();
        }
        clearRuntimeAudioBufferCache();
        await audioBufferCache.restoreFromIdb({ context: testContext(), ids: ['retained-pending-import'] });
        expect(audioBufferCache.get('retained-pending-import')?.getChannelData(0)[0]).toBeCloseTo(0.8);
    });

    it('does not let a retained old attempt completion certify a later same-ID replacement', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        controls.pauseWriteSettlements();
        audioBufferCache.set('retained-then-replaced', makeBuffer([0.4]));
        await waitForPendingWrite(controls);
        clearRuntimeAudioBufferCache({ retainedIds: ['retained-then-replaced'] });

        audioBufferCache.set('retained-then-replaced', makeBuffer([0.9]));
        const durability = audioBufferCache.ensureDurable(['retained-then-replaced']);
        let durabilitySettled = false;
        void durability.then(() => {
            durabilitySettled = true;
        });
        controls.releaseNextWriteSettlement();
        await waitForPendingWrite(controls);
        await flushIndexedDbTasks(2);
        expect(durabilitySettled).toBe(false);

        controls.releaseNextWriteSettlement();
        const receipt = await durability;
        expect(receipt.status).toBe('durable');
        if (receipt.status === 'durable') {
            receipt.release();
        }
        clearRuntimeAudioBufferCache();
        await audioBufferCache.restoreFromIdb({ context: testContext(), ids: ['retained-then-replaced'] });
        expect(audioBufferCache.get('retained-then-replaced')?.getChannelData(0)[0]).toBeCloseTo(0.9);
    });

    it.each(['replacement', 'removal', 'project transition'] as const)(
        'returns superseded when same-ID %s happens before a receipt exists',
        async (superseder) => {
            const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
            controls.pauseWriteSettlements();
            audioBufferCache.set('pending-snapshot', makeBuffer([0.2]));
            const durability = audioBufferCache.ensureDurable(['pending-snapshot']);
            await waitForPendingWrite(controls);

            if (superseder === 'replacement') {
                audioBufferCache.set('pending-snapshot', makeBuffer([0.8]));
            } else if (superseder === 'removal') {
                audioBufferCache.remove('pending-snapshot');
            } else {
                clearRuntimeAudioBufferCache();
            }
            controls.releaseNextWriteSettlement();

            await expect(durability).resolves.toEqual({ status: 'superseded' });
            for (let attempt = 0; attempt < 10; attempt++) {
                await flushIndexedDbTasks(1);
                if (controls.pendingWriteSettlementCount() > 0) {
                    controls.releaseNextWriteSettlement();
                }
            }
        }
    );

    it.each(['age', 'size', 'freeze'] as const)(
        'keeps a held required record out of %s collection while collecting an eligible peer',
        async (collector) => {
            const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
            const projectId = 1_700_000_000_000;
            const requiredId = collector === 'freeze' ? 'freeze-required' : `${collector}-required`;
            const peerId = collector === 'freeze' ? 'freeze-peer' : `${collector}-peer`;
            seedOrdinaryBuffer(controls, requiredId, [0.1], collector === 'freeze' ? projectId : undefined);
            seedOrdinaryBuffer(controls, peerId, [0.2], collector === 'freeze' ? projectId : undefined);
            const receipt = await expectDurableReceipt([requiredId]);

            if (collector === 'age') {
                await audioBufferCache.garbageCollectByAge(0);
            } else if (collector === 'size') {
                await garbageCollectCachedAudioBuffersBySize({ maxSizeBytes: 0 });
            } else {
                await audioBufferCache.garbageCollectFreezeFiles({ activeIds: new Set(), projectId });
            }

            expect(controls.committed.has(requiredId)).toBe(true);
            expect(controls.committedMeta.has(requiredId)).toBe(true);
            expect(controls.committed.has(peerId)).toBe(false);
            expect(controls.committedMeta.has(peerId)).toBe(false);
            expect(receipt.isCurrent()).toBe(true);
            receipt.release();
        }
    );

    it('does not adopt or rewrite a temporary prepared owner', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        const persisted = await audioBufferCache.persistPreparedBuffer({
            id: 'temporary-owner',
            buffer: makeBuffer([0.35]),
            leaseId: 'temporary-owner-lease',
        });
        expect(persisted.status).toBe('persisted');

        await expect(audioBufferCache.ensureDurable(['temporary-owner'])).resolves.toEqual({
            status: 'failed',
            failedIds: ['temporary-owner'],
        });
        expect(controls.committedMeta.get('temporary-owner')?.preparedOwner).toMatchObject({
            leaseId: 'temporary-owner-lease',
            status: 'temporary',
        });
        expect(audioBufferCache.get('temporary-owner')?.getChannelData(0)[0]).toBeCloseTo(0.35);
    });

    it('waits for an exact in-flight promotion and blocks a later promotion while the receipt is held', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        await audioBufferCache.persistPreparedBuffer({
            id: 'promoting-owner',
            buffer: makeBuffer([0.45]),
            leaseId: 'promoting-owner-lease',
        });
        controls.pauseWriteSettlements();
        const promotion = audioBufferCache.releasePreparedBuffer({
            id: 'promoting-owner',
            leaseId: 'promoting-owner-lease',
            disposition: 'project-owned',
        });
        const durability = audioBufferCache.ensureDurable(['promoting-owner']);
        let durabilitySettled = false;
        void durability.then(() => {
            durabilitySettled = true;
        });
        await waitForPendingWrite(controls);

        expect(durabilitySettled).toBe(false);
        await expect(settlePromiseWithWrites(promotion, controls)).resolves.toEqual({
            status: 'released',
            disposition: 'project-owned',
        });
        const receipt = await durability;
        expect(receipt.status).toBe('durable');
        if (receipt.status !== 'durable') {
            return;
        }

        const rejectedPromotion = audioBufferCache.releasePreparedBuffer({
            id: 'promoting-owner',
            leaseId: 'promoting-owner-lease',
            disposition: 'project-owned',
        });
        expect(receipt.isCurrent()).toBe(false);
        await expect(rejectedPromotion).resolves.toEqual({
            status: 'failed',
            reason: 'Prepared audio buffer ID is reserved by the project.',
        });
        expect(receipt.isCurrent()).toBe(true);
        receipt.release();
        expect(receipt.isCurrent()).toBe(false);
    });

    it('does not wait inside a held storage scope for a queued prepared settlement', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        let persistence: ReturnType<typeof audioBufferCache.persistPreparedBuffer> | undefined;

        await withProjectAudioStorageLock(async (scope) => {
            persistence = audioBufferCache.persistPreparedBuffer({
                id: 'queued-prepared-save',
                buffer: makeBuffer([0.7]),
                leaseId: 'queued-prepared-save-lease',
            });
            await expect(audioBufferCache.ensureDurable(['queued-prepared-save'], scope)).resolves.toEqual({
                status: 'superseded',
            });
        });

        await expect(persistence).resolves.toEqual({
            status: 'persisted',
            bufferId: 'queued-prepared-save',
            leaseId: 'queued-prepared-save-lease',
        });
        expect(controls.committed.get('queued-prepared-save')?.channelData[0]?.[0]).toBeCloseTo(0.7);
    });

    it('refuses an absent ID when its prepared persistence is admitted behind the durability request', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        controls.pauseWriteSettlements();
        audioBufferCache.set('later-prepared-lock-blocker', makeBuffer([0.1]));
        await waitForPendingWrite(controls);

        const durability = audioBufferCache.ensureDurable(['later-prepared']);
        const persistence = audioBufferCache.persistPreparedBuffer({
            id: 'later-prepared',
            buffer: makeBuffer([0.7]),
            leaseId: 'later-prepared-lease',
        });
        controls.releaseNextWriteSettlement();

        await expect(durability).resolves.toEqual({ status: 'superseded' });
        await expect(settlePromiseWithWrites(persistence, controls)).resolves.toEqual({
            status: 'persisted',
            bufferId: 'later-prepared',
            leaseId: 'later-prepared-lease',
        });
    });

    it('ignores a prepared admission for an unrelated ID', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        seedOrdinaryBuffer(controls, 'required-durable', [0.4]);
        controls.pauseWriteSettlements();
        audioBufferCache.set('unrelated-lock-blocker', makeBuffer([0.1]));
        await waitForPendingWrite(controls);

        const durability = audioBufferCache.ensureDurable(['required-durable']);
        const persistence = audioBufferCache.persistPreparedBuffer({
            id: 'unrelated-prepared',
            buffer: makeBuffer([0.7]),
            leaseId: 'unrelated-prepared-lease',
        });
        controls.releaseNextWriteSettlement();

        const receipt = await durability;
        expect(receipt.status).toBe('durable');
        if (receipt.status !== 'durable') {
            return;
        }
        expect(receipt.isCurrent()).toBe(true);
        await expect(settlePromiseWithWrites(persistence, controls)).resolves.toEqual({
            status: 'persisted',
            bufferId: 'unrelated-prepared',
            leaseId: 'unrelated-prepared-lease',
        });
        expect(receipt.isCurrent()).toBe(true);
        receipt.release();
    });

    it('removes a prepared ticket when lock acquisition fails without restoring a released receipt', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        seedOrdinaryBuffer(controls, 'lock-api-failure', [0.4]);
        const receipt = await expectDurableReceipt(['lock-api-failure']);
        const locks = navigator.locks;
        vi.stubGlobal('navigator', { ...navigator, locks: undefined });

        const persistence = audioBufferCache.persistPreparedBuffer({
            id: 'lock-api-failure',
            buffer: makeBuffer([0.7]),
            leaseId: 'lock-api-failure-lease',
        });
        expect(receipt.isCurrent()).toBe(false);
        await expect(persistence).rejects.toThrow('Project audio storage requires the Web Locks API');
        expect(receipt.isCurrent()).toBe(true);
        receipt.release();
        expect(receipt.isCurrent()).toBe(false);

        vi.stubGlobal('navigator', { ...navigator, locks });
    });

    it('permanently invalidates a held receipt when explicit-ID recovery is admitted', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        seedOrdinaryBuffer(controls, 'explicit-recovery', [0.4]);
        const receipt = await expectDurableReceipt(['explicit-recovery']);

        const recovery = audioBufferCache.restoreFromIdb({ context: testContext(), ids: ['explicit-recovery'] });
        expect(receipt.isCurrent()).toBe(false);
        await expect(recovery).resolves.toBe(1);
        expect(receipt.isCurrent()).toBe(false);
        receipt.release();
    });

    it('keeps a finalized prepared reopen as a no-write while a durable receipt is held', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        const id = 'finalized-reopen';
        const leaseId = 'finalized-reopen-lease';
        seedOrdinaryBuffer(controls, id, [0.45]);
        controls.committedMeta.set(id, {
            ...makeMetadata([0.45]),
            preparedOwner: {
                schemaVersion: 1,
                leaseId,
                persistenceRevision: 'finalized-reopen-persistence',
                status: 'project-owned',
            },
        });
        const receipt = await expectDurableReceipt([id]);

        const reopen = audioBufferCache.reopenPreparedBuffer({ id, leaseId, context: testContext() });
        expect(receipt.isCurrent()).toBe(false);
        await expect(reopen).resolves.toEqual({
            status: 'failed',
            reason: 'Prepared audio buffer ID is reserved by the project.',
        });
        expect(receipt.isCurrent()).toBe(true);
        expect(controls.committedMeta.get(id)?.preparedOwner).toMatchObject({
            persistenceRevision: 'finalized-reopen-persistence',
            status: 'project-owned',
        });
        receipt.release();
    });

    it('does not issue a durable receipt after transitional reopen reconciliation', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        const id = 'transitional-reopen';
        const leaseId = 'transitional-reopen-lease';
        seedOrdinaryBuffer(controls, id, [0.65]);
        controls.committedMeta.set(id, {
            ...makeMetadata([0.65]),
            preparedOwner: {
                schemaVersion: 1,
                leaseId,
                persistenceRevision: 'transitional-reopen-persistence',
                promotionRevision: 'transitional-reopen-promotion',
                status: 'project-owned',
            },
        });
        controls.pauseReadonlySettlements();

        const reopen = audioBufferCache.reopenPreparedBuffer({ id, leaseId, context: testContext() });
        const durability = audioBufferCache.ensureDurable([id]);
        let settled = false;
        const result = Promise.all([reopen, durability]);
        void result.then(() => {
            settled = true;
        });
        for (let attempt = 0; attempt < 100 && !settled; attempt++) {
            if (controls.pendingReadonlySettlementCount() > 0) {
                controls.releaseNextReadonlySettlement();
            }
            if (controls.pendingWriteSettlementCount() > 0) {
                controls.releaseNextWriteSettlement();
            }
            await flushIndexedDbTasks(1);
        }

        await expect(result).resolves.toEqual([
            { status: 'reopened', bufferId: id, ownership: 'temporary' },
            { status: 'failed', failedIds: [id] },
        ]);
        expect(controls.committedMeta.get(id)?.preparedOwner).toMatchObject({
            persistenceRevision: 'transitional-reopen-persistence',
            status: 'temporary',
        });
        expect(controls.committedMeta.get(id)?.preparedOwner?.promotionRevision).toBeUndefined();
    });

    it('protects and awaits exact in-flight prepared persistence and promotion before strengthening the receipt', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        controls.pauseWriteSettlements();
        const persistence = audioBufferCache.persistPreparedBuffer({
            id: 'prepared-in-flight',
            buffer: makeBuffer([0.55]),
            leaseId: 'prepared-in-flight-lease',
        });
        await waitForPendingWrite(controls);
        const promotion = audioBufferCache.releasePreparedBuffer({
            id: 'prepared-in-flight',
            leaseId: 'prepared-in-flight-lease',
            disposition: 'project-owned',
        });
        const durability = audioBufferCache.ensureDurable(['prepared-in-flight']);
        let durabilitySettled = false;
        void durability.then(() => {
            durabilitySettled = true;
        });
        await flushIndexedDbTasks(2);
        expect(durabilitySettled).toBe(false);

        const [persisted, promoted, receipt] = await settlePromiseWithWrites(
            Promise.all([persistence, promotion, durability]),
            controls
        );

        expect(persisted).toEqual({
            status: 'persisted',
            bufferId: 'prepared-in-flight',
            leaseId: 'prepared-in-flight-lease',
        });
        expect(promoted).toEqual({ status: 'released', disposition: 'project-owned' });
        expect(receipt.status).toBe('durable');
        if (receipt.status === 'durable') {
            receipt.release();
        }
    });

    it('releases collection protection after an in-flight prepared persistence fails', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        seedOrdinaryBuffer(controls, 'released-after-prepared-failure', [0.5]);
        controls.pauseWriteSettlements();
        controls.abortNextWrite();
        const persistence = audioBufferCache.persistPreparedBuffer({
            id: 'prepared-in-flight-failure',
            buffer: makeBuffer([0.55]),
            leaseId: 'prepared-in-flight-failure-lease',
        });
        await waitForPendingWrite(controls);
        const durability = audioBufferCache.ensureDurable([
            'released-after-prepared-failure',
            'prepared-in-flight-failure',
        ]);

        controls.releaseNextWriteSettlement();
        await expect(persistence).resolves.toEqual({
            status: 'failed',
            reason: 'IDB transaction aborted',
        });
        await expect(durability).resolves.toEqual({
            status: 'failed',
            failedIds: ['prepared-in-flight-failure'],
        });

        const deleted = await settlePromiseWithWrites(
            garbageCollectCachedAudioBuffersBySize({ maxSizeBytes: 0 }),
            controls
        );
        expect(deleted).toBe(1);
        expect(controls.committed.has('released-after-prepared-failure')).toBe(false);
    });

    it('restores only the exact finalized recovery source captured for the snapshot', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        controls.committedRecovery.set('recoverable-owner', makeRecovery('recoverable-owner', 'recovery-a', [0.6]));

        const receipt = await expectDurableReceipt(['recoverable-owner']);

        expect(Array.from(controls.committed.get('recoverable-owner')?.channelData[0] ?? [])).toEqual([
            Math.fround(0.6),
        ]);
        expect(controls.committedMeta.get('recoverable-owner')?.preparedOwner).toMatchObject({
            leaseId: 'recoverable-owner-lease',
            status: 'project-owned',
        });
        expect(controls.committedRecovery.has('recoverable-owner')).toBe(false);
        receipt.release();
    });

    it('returns superseded when a later recovery revision replaces the captured source', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        await audioBufferCache.restoreFromIdb({ context: testContext(), ids: [] });
        controls.committedRecovery.set('changed-recovery', makeRecovery('changed-recovery', 'recovery-a', [0.6]));
        controls.pauseReadonlySettlements();
        const durability = audioBufferCache.ensureDurable(['changed-recovery']);
        for (let attempt = 0; attempt < 100 && controls.pendingReadonlySettlementCount() === 0; attempt++) {
            await flushIndexedDbTasks(1);
        }
        expect(controls.pendingReadonlySettlementCount()).toBe(1);

        controls.committedRecovery.set('changed-recovery', makeRecovery('changed-recovery', 'recovery-b', [0.9]));
        controls.releaseNextReadonlySettlement();

        await expect(durability).resolves.toEqual({ status: 'superseded' });
        expect(controls.committed.has('changed-recovery')).toBe(false);
        expect(controls.committedRecovery.get('changed-recovery')).toMatchObject({ revision: 'recovery-b' });
    });

    it('aborts a held exact recovery on project transition and leaves its source recoverable', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        controls.committedRecovery.set(
            'transition-recovery',
            makeRecovery('transition-recovery', 'recovery-transition', [0.7])
        );
        controls.pauseWriteSettlements();
        const durability = audioBufferCache.ensureDurable(['transition-recovery']);
        await waitForPendingWrite(controls);

        clearRuntimeAudioBufferCache();

        await expect(durability).resolves.toEqual({ status: 'superseded' });
        expect(controls.committed.has('transition-recovery')).toBe(false);
        expect(controls.committedRecovery.get('transition-recovery')).toMatchObject({
            revision: 'recovery-transition',
        });
        controls.releaseNextWriteSettlement();
    });

    it('deduplicates shared IDs without touching unrelated durable rows', async () => {
        const controls = installFakeAudioIndexedDb({ existingStores: CURRENT_STORES });
        seedOrdinaryBuffer(controls, 'shared-buffer', [0.3]);
        seedOrdinaryBuffer(controls, 'unrelated-buffer', [0.9]);
        const unrelatedData = controls.committed.get('unrelated-buffer');
        const unrelatedMetadata = controls.committedMeta.get('unrelated-buffer');

        const receipt = await expectDurableReceipt(['shared-buffer', 'shared-buffer']);

        expect(controls.writeTransactionCount()).toBe(0);
        expect(controls.committed.get('unrelated-buffer')).toBe(unrelatedData);
        expect(controls.committedMeta.get('unrelated-buffer')).toBe(unrelatedMetadata);
        receipt.release();
    });
});
