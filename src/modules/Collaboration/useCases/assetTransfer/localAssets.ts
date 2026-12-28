import { type DurableAssetRepository } from '../../repositories/durableAssetRepository';

import { type DurableAssetOwnership } from './durableAssetOwnership';
import { type AssetTransferState, type LocalAssetEntry } from './transferState';
import { assetTransferWire } from './wire';

type RetainOriginalInput = {
    blob: Blob;
    name: string;
    hash: string;
    expectedOwnerId?: string;
    expectedLifetime?: number;
    onlyWithDirectoryPicker?: boolean;
};

type RetainOriginalOwnerContext = {
    assets: DurableAssetRepository;
    isCurrent: () => boolean;
    blob: Blob;
    name: string;
    hash: string;
};

export class LocalAssetRegistry {
    private readonly state: AssetTransferState;
    private readonly durable: DurableAssetOwnership;
    private readonly readResidentAsset: (hash: string) => Blob | undefined;

    constructor(
        state: AssetTransferState,
        durable: DurableAssetOwnership,
        readResidentAsset: (hash: string) => Blob | undefined
    ) {
        this.state = state;
        this.durable = durable;
        this.readResidentAsset = readResidentAsset;
    }

    /** Register a local asset (e.g. after recording or importing). */
    async addLocalAsset(blob: Blob, name: string): Promise<string> {
        const ownerId = this.state.ownerId;
        const lifetime = this.state.transferLifetime;
        this.assertLocalAssetAuthority(ownerId, lifetime);
        const hash = await assetTransferWire.hashBlob(blob);
        this.assertLocalAssetAuthority(ownerId, lifetime);
        await this.retainOriginal({
            blob,
            name,
            hash,
            expectedOwnerId: ownerId,
            expectedLifetime: lifetime,
            onlyWithDirectoryPicker: true,
        });
        this.assertLocalAssetAuthority(ownerId, lifetime);
        const existing = this.state.localAssets.get(hash);
        if (existing) {
            existing.durable = true;
        } else {
            this.state.localAssets.set(hash, { blob, name, durable: true, stagingLeaseIds: new Set() });
        }
        return hash;
    }

    /** Stage an import in this live Collaboration session until commit or cancellation. */
    async stageLocalAsset(blob: Blob, name: string): Promise<{ hash: string; leaseId: string }> {
        const ownerId = this.state.ownerId;
        const lifetime = this.state.transferLifetime;
        this.assertLocalAssetAuthority(ownerId, lifetime);
        const hash = await assetTransferWire.hashBlob(blob);
        this.assertLocalAssetAuthority(ownerId, lifetime);
        await this.retainOriginal({
            blob,
            name,
            hash,
            expectedOwnerId: ownerId,
            expectedLifetime: lifetime,
        });
        this.assertLocalAssetAuthority(ownerId, lifetime);
        const leaseId = `asset-stage-${crypto.randomUUID()}`;
        const existing = this.state.localAssets.get(hash);
        if (existing) {
            existing.stagingLeaseIds.add(leaseId);
        } else {
            this.state.localAssets.set(hash, { blob, name, durable: false, stagingLeaseIds: new Set([leaseId]) });
        }
        this.state.stagingLeaseHashById.set(leaseId, hash);
        return { hash, leaseId };
    }

    private assertLocalAssetAuthority(ownerId: string, lifetime: number): void {
        if (this.state.disposed) {
            throw new Error('AssetTransfer is disposed');
        }
        if (this.state.ownerId !== ownerId || this.state.transferLifetime !== lifetime) {
            throw new Error('Project original ownership changed');
        }
    }

    /** Make every verified source independently reopenable before exposing it to a clip or peer. */
    private async retainOriginal(input: RetainOriginalInput): Promise<void> {
        // Originals live in the IndexedDB durableAssets store, not a directory handle, so
        // stageLocalAsset and retainLocalOriginal only require IndexedDB (works in Firefox).
        // addLocalAsset and peer receive keep the prior directory-picker gate to preserve
        // their session-local and peer-receive storage behavior.
        if (
            typeof window === 'undefined' ||
            typeof indexedDB === 'undefined' ||
            (input.onlyWithDirectoryPicker === true && typeof window.showDirectoryPicker !== 'function')
        ) {
            return;
        }
        const expectedOwnerId = input.expectedOwnerId ?? this.state.ownerId;
        const expectedLifetime = input.expectedLifetime ?? this.state.transferLifetime;
        const isCurrent = () =>
            !this.state.disposed &&
            this.state.transferLifetime === expectedLifetime &&
            this.state.ownerId === expectedOwnerId;
        await this.durable.runOwnerOperation((assets) =>
            this.retainOriginalInOwner({
                assets,
                isCurrent,
                blob: input.blob,
                name: input.name,
                hash: input.hash,
            })
        );
    }

    private async retainOriginalInOwner(context: RetainOriginalOwnerContext): Promise<void> {
        const { assets, isCurrent, hash } = context;
        if (!isCurrent()) {
            throw new Error('Project original ownership changed');
        }
        const alreadyOwned = await assets.reopenDurableAsset(hash);
        if (!isCurrent()) {
            throw new Error('Project original ownership changed');
        }
        if (alreadyOwned.status === 'opened') {
            return;
        }
        if (alreadyOwned.reason !== 'asset-not-owned' && alreadyOwned.reason !== 'missing-asset') {
            throw new Error(`Project original could not be reopened: ${alreadyOwned.reason}`);
        }
        await this.stageAndPromoteOriginal(context);
    }

    private async stageAndPromoteOriginal(context: RetainOriginalOwnerContext): Promise<void> {
        const { assets, isCurrent, blob, name, hash } = context;
        const leaseId = `asset-original-${crypto.randomUUID()}`;
        let staged = false;
        try {
            const result = await assets.stageAsset(leaseId, blob, name);
            staged = true;
            if (!isCurrent()) {
                throw new Error('Project original staging was superseded');
            }
            if (result.hash !== hash) {
                throw new Error('Project original changed while it was staged');
            }
            const promoted = await assets.promoteStagedAsset(leaseId, hash);
            if (promoted.status === 'failed') {
                throw new Error(`Project original could not be retained: ${promoted.reason}`);
            }
            staged = false;
            if (!isCurrent()) {
                throw new Error('Project original promotion was superseded');
            }
        } catch (error) {
            if (staged) {
                const released = await assets.releaseStagedAsset(leaseId, hash);
                if (released.status === 'failed') {
                    throw new Error(`Project original staging could not be released: ${released.reason}`, {
                        cause: error,
                    });
                }
            }
            throw error;
        }
    }

    /** Release one unresolved live-session staging reference. */
    releaseStagedAsset(leaseId: string): void {
        const hash = this.state.stagingLeaseHashById.get(leaseId);
        if (!hash) {
            return;
        }
        this.state.stagingLeaseHashById.delete(leaseId);
        const entry = this.state.localAssets.get(hash);
        if (!entry) {
            return;
        }
        entry.stagingLeaseIds.delete(leaseId);
        if (!entry.durable && entry.stagingLeaseIds.size === 0) {
            this.state.localAssets.delete(hash);
        }
    }

    /** Promote one live-session staging reference to committed availability. */
    promoteStagedAsset(leaseId: string): boolean {
        if (this.state.disposed) {
            return false;
        }
        const hash = this.state.stagingLeaseHashById.get(leaseId);
        if (!hash) {
            return false;
        }
        this.state.stagingLeaseHashById.delete(leaseId);
        const entry = this.state.localAssets.get(hash);
        if (!entry) {
            throw new Error(`Cannot promote missing staged asset lease: ${leaseId}`);
        }
        if (!entry.stagingLeaseIds.delete(leaseId)) {
            throw new Error(`Cannot promote missing staged asset lease: ${leaseId}`);
        }
        entry.durable = true;
        return true;
    }

    /** Check if an asset is available locally. */
    hasAsset(hash: string): boolean {
        return this.state.localAssets.has(hash) || this.state.durableAssetCache.has(hash);
    }

    /** Get a local asset by hash. */
    getAsset(hash: string): Blob | undefined {
        return this.state.localAssets.get(hash)?.blob ?? this.state.durableAssetCache.get(hash)?.blob;
    }

    getLocalAssetEntry(hash: string): LocalAssetEntry | undefined {
        return this.state.localAssets.get(hash);
    }

    /** Carry a verified resident original forward when opening an older project. */
    async retainLocalOriginal(hash: string): Promise<boolean> {
        if (typeof window === 'undefined' || typeof indexedDB === 'undefined') {
            return false;
        }
        const blob = this.readResidentAsset(hash);
        if (!blob) {
            return false;
        }
        const ownerId = this.state.ownerId;
        const lifetime = this.state.transferLifetime;
        if ((await assetTransferWire.hashBlob(blob)) !== hash) {
            throw new Error(`Resident project original has changed: ${hash}`);
        }
        if (this.state.disposed || this.state.ownerId !== ownerId || this.state.transferLifetime !== lifetime) {
            throw new Error('Project original ownership changed');
        }
        await this.retainOriginal({ blob, name: hash, hash, expectedOwnerId: ownerId, expectedLifetime: lifetime });
        this.assertLocalAssetAuthority(ownerId, lifetime);
        return true;
    }
}
