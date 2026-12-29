import { logger } from '#/infra/logger/appLogger';
import { resolveMappedLibraryAssetCandidate } from '#/modules/SampleLibrary/useCases';

import {
    ASSET_CHUNK_INTEGRITY_VERSION,
    type ResumeAuthority,
    type ResumeChunk,
    type ResumeJournal,
    type ResumeMetadata,
} from '../../models/AssetTransferResume';
import { MAX_ASSET_MIME_LEN, MAX_ASSET_NAME_LEN, MAX_ASSET_SIZE } from '../../models/CollaborationTypes';
import { DOC_ID_ASSET } from '../../models/SyncChannelConstants';
import { type ReopenDurableAssetResult } from '../../repositories/durableAssetRepository';

import { type TransferFailureControl } from './failureTimers';
import { type LocalAssetRegistry } from './localAssets';
import { type AssetTransferState, type IncomingTransfer, type ReceiveAttempt } from './transferState';
import { assetTransferWire, type AssetControlMessage } from './wire';

type ReceivePathDependencies = {
    state: AssetTransferState;
    localAssets: LocalAssetRegistry;
    failures: TransferFailureControl;
    reopenDurableAsset: (hash: string) => Promise<ReopenDurableAssetResult>;
};

export class AssetReceivePath {
    private readonly state: AssetTransferState;
    private readonly localAssets: LocalAssetRegistry;
    private readonly failures: TransferFailureControl;
    private readonly reopenDurableAsset: (hash: string) => Promise<ReopenDurableAssetResult>;

    constructor(dependencies: ReceivePathDependencies) {
        this.state = dependencies.state;
        this.localAssets = dependencies.localAssets;
        this.failures = dependencies.failures;
        this.reopenDurableAsset = dependencies.reopenDurableAsset;
    }

    /**
     * Request a missing asset from connected peers.
     *
     * Idempotent while the request is alive: repeated calls for a hash that is
     * already held, already in flight, or still outstanding are dropped, so a
     * per-tick caller cannot flood the channel. Once a transfer aborts, the
     * hash becomes requestable again — that is what makes an interrupted asset
     * recoverable inside the same session — but only after
     * {@link ASSET_REQUEST_RETRY_COOLDOWN_MS}, and only for
     * {@link ASSET_REQUEST_MAX_ATTEMPTS} attempts in total. The caller is the
     * scheduler tick (~100/s), so this method owns the whole retry policy and
     * must stay a handful of lookups.
     */
    requestAsset(hash: string): void {
        if (this.state.disposed) {
            return;
        }
        if (
            this.localAssets.hasAsset(hash) ||
            this.state.incomingTransfers.has(hash) ||
            this.state.requestedHashes.has(hash)
        ) {
            return;
        }
        if (this.state.abandonedHashes.has(hash)) {
            return;
        }
        const notBefore = this.state.retryNotBefore.get(hash);
        if (notBefore !== undefined && Date.now() < notBefore) {
            return;
        }
        if (!this.state.durableStagingReady) {
            return;
        }

        // Mark the hash as outstanding so an incoming manifest for it is treated
        // as a solicited reply rather than an unsolicited transfer slot.
        this.state.requestedHashes.add(hash);
        const retained = this.state.retainedTransfers.get(hash);
        if (retained) {
            clearTimeout(retained.timer);
            this.state.retainedTransfers.delete(hash);
        }
        const attempt: ReceiveAttempt = {
            token: crypto.randomUUID(),
            lifetime: this.state.transferLifetime,
            partial: retained?.transfer,
            repairSequence: 0,
            badIndices: new Map(),
        };
        this.state.receiveAttempts.set(hash, attempt);
        attempt.recovery = this.recoverAndRequest(hash, attempt).catch((error: unknown) => {
            if (this.attemptIsCurrent(hash, attempt)) {
                this.failures.abortTransfer(
                    hash,
                    `asset request failed (${assetTransferWire.describeError(error)})`,
                    true
                );
            }
        });
    }

    attemptIsCurrent(hash: string, attempt: ReceiveAttempt): boolean {
        return (
            !this.state.disposed &&
            attempt.lifetime === this.state.transferLifetime &&
            this.state.receiveAttempts.get(hash) === attempt
        );
    }

    resumeAuthority(hash: string, attempt: ReceiveAttempt): ResumeAuthority {
        return { signal: this.state.resumeAbort.signal, isCurrent: () => this.attemptIsCurrent(hash, attempt) };
    }

    recordJournal(hash: string, attempt: ReceiveAttempt, metadata: ResumeMetadata): void {
        attempt.journal = metadata;
        const known = this.state.journalByHash.get(hash);
        if (
            this.attemptIsCurrent(hash, attempt) ||
            (known?.writerId === metadata.writerId && known.generation === metadata.generation)
        ) {
            this.state.journalByHash.set(hash, metadata);
        }
    }

    private async recoverAndRequest(hash: string, attempt: ReceiveAttempt): Promise<void> {
        const restoredCurrent = await this.restoreJournalProgress(hash, attempt);
        if (!restoredCurrent) {
            return;
        }
        if (await this.assembleRestoredTransferIfComplete(hash, attempt)) {
            return;
        }
        attempt.localLookupInProgress = true;
        try {
            if (await this.fulfillFromDurableOriginal(hash, attempt)) {
                return;
            }
            if (await this.fulfillFromMappedLibrary(hash, attempt)) {
                return;
            }
        } finally {
            attempt.localLookupInProgress = false;
        }
        if (!this.attemptIsCurrent(hash, attempt)) {
            return;
        }

        const msg = buildAssetRequestMessage(hash, attempt);
        attempt.requestIssued = true;
        this.failures.armStallTimer(hash);
        this.state.peerManager.broadcastCrdtSync({
            type: 'crdt-sync',
            docId: DOC_ID_ASSET,
            data: JSON.stringify(msg),
        });
    }

    private async restoreJournalProgress(hash: string, attempt: ReceiveAttempt): Promise<boolean> {
        try {
            const journal = await this.state.resumeRepository.claim(
                hash,
                attempt.token,
                this.resumeAuthority(hash, attempt)
            );
            if (journal) {
                this.recordJournal(hash, attempt, journal.metadata);
            }
            if (!this.attemptIsCurrent(hash, attempt)) {
                return false;
            }
            if (journal) {
                const restored = await this.restoreJournalChunks(hash, attempt, journal);
                if (!restored) {
                    return false;
                }
            }
        } catch (error) {
            if (!this.attemptIsCurrent(hash, attempt)) {
                return false;
            }
            attempt.persistenceUnavailable = true;
            logger.warn('[AssetTransfer] Resume storage could not be read:', error);
        }
        return this.attemptIsCurrent(hash, attempt);
    }

    private async restoreJournalChunks(
        hash: string,
        attempt: ReceiveAttempt,
        journal: ResumeJournal
    ): Promise<boolean> {
        attempt.partial = undefined;
        const chunks = new Map<number, Uint8Array>();
        const corrupt: number[] = [];
        for await (const entry of journal.chunks) {
            if (!this.attemptIsCurrent(hash, attempt)) {
                return false;
            }
            const chunk = entry.chunk;
            const expectedSize = Math.min(
                journal.metadata.manifest.chunkSize,
                journal.metadata.manifest.size - entry.index * journal.metadata.manifest.chunkSize
            );
            const validChunk = await restorableJournalChunk(chunk, expectedSize);
            if (validChunk) {
                chunks.set(entry.index, validChunk.data);
            } else {
                corrupt.push(entry.index);
            }
            if (!this.attemptIsCurrent(hash, attempt)) {
                return false;
            }
        }
        if (corrupt.length > 0) {
            const metadata = await this.state.resumeRepository.discard(
                journal.metadata,
                corrupt,
                this.resumeAuthority(hash, attempt)
            );
            this.recordJournal(hash, attempt, metadata);
        }
        attempt.partial = {
            manifest: { ...journal.metadata.manifest, integrityVersion: ASSET_CHUNK_INTEGRITY_VERSION },
            peerId: '',
            chunks,
            receivedBitmap: new Set(chunks.keys()),
            pendingIndices: new Map(),
        };
        attempt.restored = true;
        return true;
    }

    private async assembleRestoredTransferIfComplete(hash: string, attempt: ReceiveAttempt): Promise<boolean> {
        const partial = attempt.partial;
        if (!partial || partial.receivedBitmap.size !== partial.manifest.chunkCount) {
            return false;
        }
        attempt.assembling = true;
        this.failures.clearStallTimer(hash);
        await this.assembleAsset(hash, partial, attempt);
        return true;
    }

    private async fulfillFromDurableOriginal(hash: string, attempt: ReceiveAttempt): Promise<boolean> {
        // Opening an already-owned original reads owned durable bytes and needs no resume-journal
        // write, so unreadable partial-transfer storage must not hide it from this local lookup.
        const opened = await this.reopenDurableAsset(hash);
        if (!this.attemptIsCurrent(hash, attempt)) {
            return false;
        }
        if (opened.status === 'opened') {
            attempt.assembling = true;
            await this.publishVerifiedAsset(hash, opened.blob, opened.name, attempt);
            return true;
        }
        if (opened.reason !== 'asset-not-owned' && opened.reason !== 'missing-asset') {
            throw new Error(`Project original failed integrity verification: ${opened.reason}`);
        }
        return false;
    }

    private async fulfillFromMappedLibrary(hash: string, attempt: ReceiveAttempt): Promise<boolean> {
        if (attempt.persistenceUnavailable) {
            return false;
        }
        const isCurrent = () => this.attemptIsCurrent(hash, attempt);
        let resolved: { blob: Blob; name: string } | false;
        try {
            const file = await resolveMappedLibraryAssetCandidate({ hash, isCurrent });
            if (!isCurrent()) {
                return false;
            }
            if (!isMappedLibraryFileAdmissible(file)) {
                return false;
            }
            resolved = await this.readMappedLibraryFile(file, hash, isCurrent);
        } catch {
            return false;
        }
        if (!isCurrent()) {
            return false;
        }
        if (resolved === false) {
            return false;
        }
        attempt.assembling = true;
        await this.publishVerifiedAsset(hash, resolved.blob, resolved.name, attempt);
        return true;
    }

    private async readMappedLibraryFile(
        file: File,
        hash: string,
        isCurrent: () => boolean
    ): Promise<{ blob: Blob; name: string } | false> {
        const buffer = await file.arrayBuffer();
        if (!isCurrent() || buffer.byteLength !== file.size) {
            return false;
        }
        const copied = new Uint8Array(buffer.byteLength);
        copied.set(new Uint8Array(buffer));
        if ((await assetTransferWire.hashBytes(copied)) !== hash || !isCurrent()) {
            return false;
        }
        return { blob: new Blob([copied], { type: file.type }), name: file.name };
    }

    private async publishVerifiedAsset(hash: string, blob: Blob, name: string, attempt: ReceiveAttempt): Promise<void> {
        if (!this.attemptIsCurrent(hash, attempt)) {
            return;
        }
        await this.localAssets.retainOriginal({
            blob,
            name,
            hash,
            expectedOwnerId: this.state.ownerId,
            expectedLifetime: this.state.transferLifetime,
            onlyWithDirectoryPicker: true,
        });
        if (!this.attemptIsCurrent(hash, attempt)) {
            return;
        }
        if (attempt.journal) {
            const removed = await this.state.resumeRepository.remove(
                attempt.journal,
                this.resumeAuthority(hash, attempt)
            );
            if (!this.attemptIsCurrent(hash, attempt)) {
                return;
            }
            if (!removed) {
                throw new Error('Asset resume completion was superseded');
            }
            if (this.state.journalByHash.get(hash) === attempt.journal) {
                this.state.journalByHash.delete(hash);
            }
        }

        // Both verified sources publish owned resident bytes; durable original
        // ownership still requires explicit hash-bound stage/promotion.
        this.state.localAssets.set(hash, { blob, name, durable: true, stagingLeaseIds: new Set() });
        this.state.incomingTransfers.delete(hash);
        this.failures.clearStallTimer(hash);
        this.state.requestedHashes.delete(hash);
        this.state.receiveAttempts.delete(hash);
        this.state.retryNotBefore.delete(hash);
        this.state.failedAttempts.delete(hash);
        this.state.callbacks.onAssetAvailable(hash);
    }

    /**
     * Turn a fully-received transfer into a verified local asset.
     *
     * The caller has already released the transfer slot and cleared the stall
     * timer, so nothing else will ever end this hash: every exit here must be
     * terminal *and* reported. A silent return would leave the hash outstanding
     * with no timer armed — unrecoverable even by the stall path — which is why
     * the missing-chunk case and every rejection (a digest or `arrayBuffer` over
     * a half-gigabyte blob can fail on memory alone) route through
     * `abortTransfer` rather than escaping under the caller's `void`.
     */
    async assembleAsset(hash: string, transfer: IncomingTransfer, attempt: ReceiveAttempt): Promise<void> {
        const isCurrent = () =>
            !this.state.disposed &&
            attempt.lifetime === this.state.transferLifetime &&
            this.state.receiveAttempts.get(hash) === attempt;
        try {
            const sortedChunks: Uint8Array[] = [];
            for (let index = 0; index < transfer.manifest.chunkCount; index++) {
                const chunk = transfer.chunks.get(index);
                if (!chunk) {
                    this.failures.abortTransfer(hash, `chunk ${index} was missing at assembly`);
                    return;
                }
                sortedChunks.push(chunk);
            }

            const totalSize = sortedChunks.reduce((sum, context) => sum + context.length, 0);
            if (totalSize !== transfer.manifest.size) {
                this.failures.abortTransfer(hash, 'assembled size differs from the manifest');
                return;
            }
            const assembled = new Uint8Array(totalSize);
            let offset = 0;
            for (const chunk of sortedChunks) {
                assembled.set(chunk, offset);
                offset += chunk.length;
            }

            const blob = new Blob([assembled], { type: transfer.manifest.mime });

            // Verify integrity before accepting the asset.
            const actualHash = await assetTransferWire.hashBlob(blob);
            if (!isCurrent()) {
                return;
            }
            if (actualHash !== hash) {
                this.failures.abortTransfer(hash, `integrity check failed (received ${actualHash})`);
                return;
            }
            await this.publishVerifiedAsset(hash, blob, transfer.manifest.name, attempt);
        } catch (error) {
            if (isCurrent()) {
                this.failures.abortTransfer(hash, `assembly failed (${assetTransferWire.describeError(error)})`, true);
            }
        }
    }
}

async function restorableJournalChunk(
    chunk: ResumeChunk | null,
    expectedSize: number
): Promise<ResumeChunk | undefined> {
    if (!chunk) {
        return undefined;
    }
    if (chunk.data.byteLength !== expectedSize) {
        return undefined;
    }
    if (!assetTransferWire.isChunkDigest(chunk.digest)) {
        return undefined;
    }
    if ((await assetTransferWire.hashBytes(chunk.data)) !== chunk.digest) {
        return undefined;
    }
    return chunk;
}

function isMappedLibraryFileAdmissible(file: File | null): file is File {
    if (!file) {
        return false;
    }
    if (!Number.isSafeInteger(file.size) || file.size === 0 || file.size > MAX_ASSET_SIZE) {
        return false;
    }
    if (file.name.length === 0 || file.name.length > MAX_ASSET_NAME_LEN) {
        return false;
    }
    return file.type.length <= MAX_ASSET_MIME_LEN;
}

function buildAssetRequestMessage(hash: string, attempt: ReceiveAttempt): AssetControlMessage {
    return {
        type: 'asset.request',
        hash,
        missingChunks: collectMissingChunks(attempt.partial),
        attemptToken: attempt.token,
        integrityVersion: ASSET_CHUNK_INTEGRITY_VERSION,
    };
}

function collectMissingChunks(partial: IncomingTransfer | undefined): number[] {
    if (!partial) {
        return [];
    }
    const missing: number[] = [];
    for (let index = 0; index < partial.manifest.chunkCount; index++) {
        if (!partial.receivedBitmap.has(index)) {
            missing.push(index);
        }
    }
    return missing;
}
