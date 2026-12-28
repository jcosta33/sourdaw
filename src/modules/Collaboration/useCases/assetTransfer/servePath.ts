import { ASSET_CHUNK_INTEGRITY_VERSION } from '../../models/AssetTransferResume';
import {
    ASSET_CHUNK_SIZE,
    MAX_ASSET_SIZE,
    MAX_CONCURRENT_ASSET_RESPONSES_PER_PEER,
    type PeerId,
} from '../../models/CollaborationTypes';
import { DOC_ID_ASSET } from '../../models/SyncChannelConstants';

import { type DurableAssetOwnership } from './durableAssetOwnership';
import { type LocalAssetRegistry } from './localAssets';
import {
    type AssetTransferState,
    type DurableAssetCacheEntry,
    type ResponseRequest,
    type ResponseSlot,
} from './transferState';
import { assetTransferWire, type AssetControlMessage, type AssetManifest } from './wire';

type AssetRequestInput = {
    peerId: PeerId;
    hash: string;
    missingChunks: unknown;
    attemptToken?: string;
    integrityVersion?: typeof ASSET_CHUNK_INTEGRITY_VERSION;
    repairSequence?: number;
};

type NewResponseSlotInput = {
    peerId: PeerId;
    hash: string;
    serving: Map<string, ResponseSlot>;
    request: ResponseRequest;
};

type AssetResponseInput = {
    peerId: PeerId;
    hash: string;
    entry: DurableAssetCacheEntry;
    request: ResponseRequest;
    isCurrent: () => boolean;
};

type RequestedChunksInput = {
    peerId: PeerId;
    hash: string;
    blob: Blob;
    request: ResponseRequest;
    chunksToSend: number[];
    isCurrent: () => boolean;
};

export class AssetServePath {
    private readonly state: AssetTransferState;
    private readonly durable: DurableAssetOwnership;
    private readonly localAssets: LocalAssetRegistry;

    constructor(state: AssetTransferState, durable: DurableAssetOwnership, localAssets: LocalAssetRegistry) {
        this.state = state;
        this.durable = durable;
        this.localAssets = localAssets;
    }

    async handleAssetRequest(input: AssetRequestInput): Promise<void> {
        const { peerId, hash } = input;
        const serving = this.state.servingHashesByPeer.get(peerId) ?? new Map<string, ResponseSlot>();
        const existing = serving.get(hash);
        if (isRepeatedResponse(existing, input.attemptToken, input.repairSequence)) {
            return;
        }
        if (!existing && serving.size >= MAX_CONCURRENT_ASSET_RESPONSES_PER_PEER) {
            return;
        }
        // Normalize before retaining a successor; remote arrays never live in a slot.
        const request = buildResponseRequest(input);
        if (existing) {
            existing.successor = request;
            return;
        }
        await this.serveFromNewSlot({ peerId, hash, serving, request });
    }

    private async serveFromNewSlot(input: NewResponseSlotInput): Promise<void> {
        const { peerId, hash, serving, request } = input;
        const slot: ResponseSlot = { current: request };
        const lifetime = this.state.transferLifetime;
        const isLive = () =>
            !this.state.disposed && lifetime === this.state.transferLifetime && serving.get(hash) === slot;
        serving.set(hash, slot);
        this.state.servingHashesByPeer.set(peerId, serving);
        try {
            let entry: DurableAssetCacheEntry | undefined = this.localAssets.getLocalAssetEntry(hash);
            if (!entry) {
                const durable = await this.durable.runOwnerOperation((assets) => assets.reopenDurableAsset(hash));
                if (!isLive()) {
                    return;
                }
                if (durable.status === 'failed') {
                    this.state.durableAssetCache.delete(hash);
                    return;
                }
                entry = { blob: durable.blob, name: durable.name };
                this.state.durableAssetCache.set(hash, entry);
            }
            while (isLive()) {
                const current = slot.current;
                function isCurrent() {
                    const queuedRepair =
                        slot.successor?.attemptToken === current.attemptToken &&
                        slot.successor?.repairSequence !== undefined;
                    return isLive() && slot.current === current && (!slot.successor || queuedRepair);
                }
                try {
                    await this.sendAssetResponse({ peerId, hash, entry, request: current, isCurrent });
                } catch (error) {
                    if (!slot.successor) {
                        throw error;
                    }
                }
                if (!isLive() || !slot.successor) {
                    return;
                }
                slot.current = slot.successor;
                slot.successor = undefined;
            }
        } finally {
            serving.delete(hash);
            if (serving.size === 0 && this.state.servingHashesByPeer.get(peerId) === serving) {
                this.state.servingHashesByPeer.delete(peerId);
            }
        }
    }

    private async sendAssetResponse(input: AssetResponseInput): Promise<void> {
        const { peerId, hash, entry, request, isCurrent } = input;
        const { blob, name } = entry;
        const chunkCount = Math.ceil(blob.size / ASSET_CHUNK_SIZE);
        const manifest: AssetManifest = {
            hash,
            size: blob.size,
            chunkSize: ASSET_CHUNK_SIZE,
            chunkCount,
            name,
            mime: blob.type || 'application/octet-stream',
            integrityVersion: request.integrityVersion,
        };

        // The manifest must land before its chunks: a chunk for a hash with no
        // manifest is rejected by `handleChunk`.
        if (!isCurrent()) {
            return;
        }
        await this.state.peerManager.sendCrdtSync({
            peerId,
            message: {
                type: 'crdt-sync',
                docId: DOC_ID_ASSET,
                data: JSON.stringify({
                    type: 'asset.manifest',
                    manifest,
                    attemptToken: request.attemptToken,
                } satisfies AssetControlMessage),
            },
        });

        await this.sendRequestedChunks({
            peerId,
            hash,
            blob,
            request,
            chunksToSend: selectChunksToSend(request, chunkCount),
            isCurrent,
        });
    }

    private async sendRequestedChunks(input: RequestedChunksInput): Promise<void> {
        const { peerId, hash, blob, request, chunksToSend, isCurrent } = input;
        for (const index of chunksToSend) {
            if (!isCurrent()) {
                return;
            }
            const start = index * ASSET_CHUNK_SIZE;
            const end = Math.min(start + ASSET_CHUNK_SIZE, blob.size);
            const slice = blob.slice(start, end);
            const buffer = await slice.arrayBuffer();
            if (!isCurrent()) {
                return;
            }
            const base64 = assetTransferWire.arrayBufferToBase64(buffer);
            let digest: string | undefined;
            if (request.integrityVersion === ASSET_CHUNK_INTEGRITY_VERSION) {
                digest = await assetTransferWire.hashBytes(new Uint8Array(buffer));
            }
            if (!isCurrent()) {
                return;
            }

            await this.state.peerManager.sendCrdtSyncBuffered({
                peerId,
                message: {
                    type: 'crdt-sync',
                    docId: DOC_ID_ASSET,
                    data: JSON.stringify({
                        type: 'asset.chunk',
                        attemptToken: request.attemptToken,
                        hash,
                        index,
                        data: base64,
                        digest,
                        repairSequence: request.repairSequence,
                    } satisfies AssetControlMessage),
                },
            });
        }
    }
}

function buildResponseRequest(input: AssetRequestInput): ResponseRequest {
    return {
        attemptToken: input.attemptToken,
        integrityVersion: input.integrityVersion,
        repairSequence: input.repairSequence,
        missingChunks: readMissingChunks(input.missingChunks),
    };
}

function readMissingChunks(missingChunks: unknown): number[] | undefined {
    if (!assetTransferWire.isNonEmptyIndexList(missingChunks)) {
        return undefined;
    }
    return assetTransferWire.boundedChunkIndices(missingChunks, Math.ceil(MAX_ASSET_SIZE / ASSET_CHUNK_SIZE));
}

/**
 * Send requested chunks (or all if none specified). `missingChunks` is
 * remote input: an unbounded, duplicate-laden or out-of-range list would
 * otherwise drive an arbitrarily long slice-encode-send loop on this
 * peer. Bound while filtering, never before: deduplicating first would
 * materialize a `Set` at the sender's declared cardinality, which the
 * CRDT framing lets reach tens of millions of elements.
 */
function selectChunksToSend(request: ResponseRequest, chunkCount: number): number[] {
    if (request.missingChunks) {
        return assetTransferWire.boundedChunkIndices(request.missingChunks, chunkCount);
    }
    return Array.from({ length: chunkCount }, (_, index) => index);
}

function isRepeatedResponse(
    existing: ResponseSlot | undefined,
    attemptToken: string | undefined,
    repairSequence: number | undefined
): boolean {
    if (!existing) {
        return false;
    }
    if (isStaleResponse(existing, attemptToken, repairSequence)) {
        return true;
    }
    return isDuplicateResponse(existing, attemptToken, repairSequence);
}

function isStaleResponse(
    existing: ResponseSlot,
    attemptToken: string | undefined,
    repairSequence: number | undefined
): boolean {
    if (attemptToken !== existing.current.attemptToken) {
        return false;
    }
    const highestSequence = Math.max(existing.current.repairSequence ?? 0, existing.successor?.repairSequence ?? 0);
    return (repairSequence ?? 0) < highestSequence;
}

function isDuplicateResponse(
    existing: ResponseSlot,
    attemptToken: string | undefined,
    repairSequence: number | undefined
): boolean {
    if (attemptToken === existing.current.attemptToken && repairSequence === existing.current.repairSequence) {
        return true;
    }
    const successor = existing.successor;
    if (!successor) {
        return false;
    }
    return attemptToken === successor.attemptToken && repairSequence === successor.repairSequence;
}
