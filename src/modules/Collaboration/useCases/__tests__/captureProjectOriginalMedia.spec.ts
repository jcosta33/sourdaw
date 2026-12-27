import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { collaborationAssetOwnership } from '../../ports/collaborationAssetOwner';
import { createDurableAssetIndexedDb } from '../../repositories/durableAssetIndexedDb';
import { createDurableAssetRepository } from '../../repositories/durableAssetRepository';
import { PeerConnectionManager } from '../../repositories/peerConnection';
import { AssetTransfer } from '../assetTransfer';
import { captureProjectOriginalMedia } from '../captureProjectOriginalMedia';

import type { getAssetTransfer } from '../collaboration/getAssetTransfer';

const indexedDb = createDurableAssetIndexedDb();

const holder = vi.hoisted(() => ({ transfer: null as ReturnType<typeof getAssetTransfer> | undefined }));

vi.mock('../collaboration/getAssetTransfer', () => ({
    getAssetTransfer: () => holder.transfer ?? null,
}));

const transfers: AssetTransfer[] = [];

beforeAll(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const nativeClone = structuredClone;
    vi.stubGlobal('structuredClone', (value: unknown) => {
        const cloned: unknown = nativeClone(value);
        if (
            typeof value === 'object' &&
            value !== null &&
            'blob' in value &&
            value.blob instanceof Blob &&
            typeof cloned === 'object' &&
            cloned !== null
        ) {
            Reflect.set(cloned, 'blob', value.blob.slice(0, value.blob.size, value.blob.type));
        }
        return cloned;
    });
});

beforeEach(() => {
    vi.stubGlobal('showDirectoryPicker', undefined);
});

afterEach(() => {
    for (const transfer of transfers.splice(0)) {
        transfer.dispose();
    }
    holder.transfer = null;
    vi.restoreAllMocks();
});

afterAll(() => vi.unstubAllGlobals());

function makeTransfer(ownerId: string): AssetTransfer {
    const peerManager = new PeerConnectionManager({
        onMessage: () => undefined,
        onConnected: () => undefined,
        onDisconnected: () => undefined,
    });
    const transfer = new AssetTransfer(
        peerManager,
        {
            onAssetAvailable: () => undefined,
            onProgress: () => undefined,
            onTransferFailed: () => undefined,
        },
        ownerId,
        createDurableAssetRepository(ownerId)
    );
    transfers.push(transfer);
    return transfer;
}

async function stagePromotedWav(transfer: AssetTransfer, bytes: Uint8Array<ArrayBuffer>, name: string) {
    const staged = await transfer.stageLocalAsset(new Blob([bytes], { type: 'audio/wav' }), name);
    expect(transfer.promoteStagedAsset(staged.leaseId)).toBe(true);
    return staged;
}

describe('captureProjectOriginalMedia without showDirectoryPicker (Firefox)', () => {
    it('captures a freshly imported and promoted WAV original from IndexedDB', async () => {
        const owner = `capture-owned-${crypto.randomUUID()}`;
        const bytes = new Uint8Array([82, 73, 70, 70, 36, 0, 0, 0, 87, 65, 86, 69, 1, 2, 3, 4]);
        const transfer = makeTransfer(owner);
        holder.transfer = transfer;
        vi.spyOn(collaborationAssetOwnership, 'getOwnerId').mockReturnValue(owner);

        // Exact production import sequence: stageLocalAsset followed by promoteStagedAsset.
        const staged = await stagePromotedWav(transfer, bytes, 'fresh.wav');

        const captured = await captureProjectOriginalMedia(owner, [staged.hash], () => true);

        expect(captured.unavailable).toEqual([]);
        expect([...captured.media.keys()]).toEqual([staged.hash]);
        const original = captured.media.get(staged.hash);
        expect(original).toBeInstanceOf(Blob);
        expect(Array.from(new Uint8Array(await original!.arrayBuffer()))).toEqual(Array.from(bytes));
    });

    it('keeps an unowned foreign hash unavailable while capturing the owned original', async () => {
        const owner = `capture-mixed-owned-${crypto.randomUUID()}`;
        const otherOwner = `capture-mixed-foreign-${crypto.randomUUID()}`;
        const bytes = new Uint8Array([82, 73, 70, 70, 71, 72, 73, 74, 75, 76]);
        const otherBytes = new Uint8Array([82, 73, 70, 70, 91, 92, 93, 94, 95, 96]);
        const transfer = makeTransfer(owner);
        holder.transfer = transfer;
        const getOwnerId = vi.spyOn(collaborationAssetOwnership, 'getOwnerId').mockReturnValue(owner);

        const staged = await stagePromotedWav(transfer, bytes, 'owned.wav');
        const foreignBlob = new Blob([otherBytes], { type: 'audio/wav' });
        const foreignHash = await indexedDb.hashBlob(foreignBlob);
        const foreignRepository = createDurableAssetRepository(otherOwner);
        const foreignStage = await foreignRepository.stageAsset(
            `foreign-lease-${crypto.randomUUID()}`,
            foreignBlob,
            'foreign.wav'
        );
        await foreignRepository.promoteStagedAsset(foreignStage.leaseId, foreignHash);
        expect(await transfer.reopenDurableAsset(foreignHash)).toMatchObject({
            status: 'failed',
            reason: 'asset-not-owned',
        });

        const captured = await captureProjectOriginalMedia(owner, [staged.hash, foreignHash], () => true);

        expect(captured.unavailable).toEqual([foreignHash]);
        expect([...captured.media.keys()]).toEqual([staged.hash]);
        const original = captured.media.get(staged.hash);
        expect(original).toBeInstanceOf(Blob);
        expect(Array.from(new Uint8Array(await original!.arrayBuffer()))).toEqual(Array.from(bytes));
        expect(getOwnerId).toHaveBeenCalled();
    });

    it('rejects when the active project owner differs from the requested project', async () => {
        const owner = `capture-owner-${crypto.randomUUID()}`;
        const otherProjectId = `capture-other-${crypto.randomUUID()}`;
        const bytes = new Uint8Array([82, 73, 70, 70, 1, 3, 5, 7, 9, 11]);
        const transfer = makeTransfer(owner);
        holder.transfer = transfer;
        vi.spyOn(collaborationAssetOwnership, 'getOwnerId').mockReturnValue(owner);
        const staged = await stagePromotedWav(transfer, bytes, 'fresh.wav');

        await expect(captureProjectOriginalMedia(otherProjectId, [staged.hash], () => true)).rejects.toThrow(
            'Project original media owner changed'
        );
    });
});
