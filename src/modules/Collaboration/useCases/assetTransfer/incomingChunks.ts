import { logger } from '#/infra/logger/appLogger';
import { base64ToBytes } from '#/utils/base64';

import { ASSET_CHUNK_INTEGRITY_VERSION } from '../../models/AssetTransferResume';
import { ASSET_REQUEST_MAX_ATTEMPTS, type PeerId, type PeerMessage } from '../../models/CollaborationTypes';
import { DOC_ID_ASSET } from '../../models/SyncChannelConstants';

import { type TransferFailureControl, ignoreRejection } from './failureTimers';
import { type LocalAssetRegistry } from './localAssets';
import { type AssetReceivePath } from './receivePath';
import { type AssetServePath } from './servePath';
import { type AssetTransferState, type IncomingTransfer, type ReceiveAttempt } from './transferState';
import { assetTransferWire, type AssetControlMessage, type AssetManifest } from './wire';

type QueuedChunk = {
    peerId: PeerId;
    hash: string;
    index: number;
    encoded: unknown;
    attemptToken?: string;
    digest?: string;
    repairSequence?: number;
};

type IncomingChunkMessage = {
    peerId: PeerId;
    hash: string;
    index: number;
    encoded: unknown;
    attemptToken?: string;
    repairSequence?: number;
    digest: unknown;
};

type ChunkContext = {
    input: QueuedChunk;
    transfer: IncomingTransfer;
    attempt: ReceiveAttempt;
};

type DecodedChunk = ChunkContext & { data: Uint8Array };

type AppendChunkInput = {
    attempt: ReceiveAttempt;
    hash: string;
    index: number;
    data: Uint8Array;
    digest: string;
};

type ResumablePartialInput = {
    partial: IncomingTransfer;
    peerId: PeerId;
    attempt: ReceiveAttempt;
    manifest: AssetManifest;
    attemptToken: string | undefined;
};

type IncomingChunkDependencies = {
    state: AssetTransferState;
    localAssets: LocalAssetRegistry;
    failures: TransferFailureControl;
    serve: AssetServePath;
    receive: AssetReceivePath;
};

export class AssetIncomingChunks {
    private readonly state: AssetTransferState;
    private readonly localAssets: LocalAssetRegistry;
    private readonly failures: TransferFailureControl;
    private readonly serve: AssetServePath;
    private readonly receive: AssetReceivePath;

    constructor(dependencies: IncomingChunkDependencies) {
        this.state = dependencies.state;
        this.localAssets = dependencies.localAssets;
        this.failures = dependencies.failures;
        this.serve = dependencies.serve;
        this.receive = dependencies.receive;
    }

    /** Handle an incoming asset-related message. */
    async handleMessage(peerId: PeerId, message: PeerMessage): Promise<void> {
        if (this.state.disposed) {
            return;
        }
        if (message.type !== 'crdt-sync' || message.docId !== DOC_ID_ASSET) {
            return;
        }

        try {
            const data: unknown = JSON.parse(message.data);
            await this.handleDecodedMessage(peerId, data);
        } catch (error) {
            logger.warn('[AssetTransfer] Failed to handle message:', error);
        }
    }

    private async handleDecodedMessage(peerId: PeerId, data: unknown): Promise<void> {
        if (!assetTransferWire.isRecord(data)) {
            return;
        }
        const envelope = assetTransferWire.readControlEnvelope(data);
        if (!envelope) {
            return;
        }
        if (data.type === 'asset.request' && typeof data.hash === 'string') {
            await this.serve.handleAssetRequest({
                peerId,
                hash: data.hash,
                missingChunks: data.missingChunks,
                attemptToken: envelope.attemptToken,
                integrityVersion: envelope.integrityVersion,
                repairSequence: envelope.repairSequence,
            });
            return;
        }
        if (data.type === 'asset.manifest' && assetTransferWire.isManifestSane(data.manifest)) {
            this.handleManifest(peerId, data.manifest, envelope.attemptToken);
            return;
        }
        if (data.type === 'asset.chunk' && typeof data.hash === 'string' && typeof data.index === 'number') {
            await this.handleChunkMessage({
                peerId,
                hash: data.hash,
                index: data.index,
                encoded: data.data,
                attemptToken: envelope.attemptToken,
                repairSequence: envelope.repairSequence,
                digest: data.digest,
            });
        }
    }

    private async handleChunkMessage(message: IncomingChunkMessage): Promise<void> {
        const { peerId, hash, index, encoded, attemptToken, repairSequence } = message;
        const transfer = this.state.incomingTransfers.get(hash);
        const attempt = this.state.receiveAttempts.get(hash);
        if (!transfer || transfer.peerId !== peerId || transfer.attemptToken !== attemptToken || !attempt) {
            return;
        }
        if (attempt.badIndices.has(index) && attempt.badIndices.get(index) !== repairSequence) {
            return;
        }
        if (!this.admitChunk(hash, index, encoded, transfer)) {
            return;
        }
        let digest: string | undefined;
        if (assetTransferWire.isChunkDigest(message.digest)) {
            digest = message.digest;
        }
        await this.queueAcceptedChunk({ peerId, hash, index, encoded, attemptToken, digest, repairSequence }, transfer);
    }

    /** Bound queued payloads before an awaited digest or transaction can retain them. */
    private admitChunk(hash: string, index: number, data: unknown, transfer: IncomingTransfer): data is string {
        if (!Number.isInteger(index) || index < 0 || index >= transfer.manifest.chunkCount) {
            this.failures.abortTransfer(hash, `chunk ${index} is outside the declared range`);
            return false;
        }
        if (typeof data !== 'string') {
            this.failures.abortTransfer(hash, `chunk ${index} payload is not a string`);
            return false;
        }
        if (data.length > assetTransferWire.base64LengthFor(transfer.manifest.chunkSize)) {
            this.failures.abortTransfer(
                hash,
                `chunk ${index} encodes more than the declared chunk size ${transfer.manifest.chunkSize}`
            );
            return false;
        }
        return !transfer.receivedBitmap.has(index) && !transfer.pendingIndices.has(index);
    }

    private async queueAcceptedChunk(input: QueuedChunk, transfer: IncomingTransfer): Promise<void> {
        const { hash, index } = input;
        const reservation = Symbol();
        transfer.pendingIndices.set(index, reservation);
        const prior = this.state.chunkTails.get(hash) ?? Promise.resolve();
        const next = prior.then(() => this.handleChunk(input));
        this.state.chunkTails.set(hash, next);
        try {
            await next;
        } catch (error) {
            if (this.state.incomingTransfers.get(hash) === transfer) {
                this.failures.abortTransfer(
                    hash,
                    `chunk verification failed (${assetTransferWire.describeError(error)})`,
                    true
                );
            }
        } finally {
            if (transfer.pendingIndices.get(index) === reservation) {
                transfer.pendingIndices.delete(index);
            }
            if (this.state.chunkTails.get(hash) === next) {
                this.state.chunkTails.delete(hash);
            }
        }
    }

    private async handleChunk(input: QueuedChunk): Promise<void> {
        if (this.state.disposed) {
            return;
        }
        const { peerId, hash, attemptToken } = input;
        const transfer = this.state.incomingTransfers.get(hash);
        if (!transfer || transfer.peerId !== peerId || transfer.attemptToken !== attemptToken) {
            return;
        }
        const attempt = this.state.receiveAttempts.get(hash);
        if (!attempt) {
            return;
        }
        try {
            await transfer.journalReady;
        } catch (error) {
            if (this.receive.attemptIsCurrent(hash, attempt)) {
                this.failures.abortTransfer(
                    hash,
                    `resume storage failed (${assetTransferWire.describeError(error)})`,
                    true
                );
            }
            return;
        }
        if (!this.receive.attemptIsCurrent(hash, attempt) || this.state.incomingTransfers.get(hash) !== transfer) {
            return;
        }
        const data = this.decodeAdmittedChunk(input, transfer);
        if (!data) {
            return;
        }
        await this.handleDecodedChunk({ input, transfer, attempt, data });
    }

    private decodeAdmittedChunk(input: QueuedChunk, transfer: IncomingTransfer): Uint8Array | undefined {
        const { hash, index, encoded } = input;
        const { manifest } = transfer;
        // Reject out-of-range indices. A malicious peer could otherwise store
        // chunks at arbitrary indices (including indices >= chunkCount),
        // growing transfer.chunks without bound.
        if (!Number.isInteger(index) || index < 0 || index >= manifest.chunkCount) {
            this.failures.abortTransfer(hash, `chunk ${index} is outside the declared range`);
            return undefined;
        }

        // Bound the payload before decoding it, not after. Decoding allocates
        // the full chunk, so a payload that is certain to be refused still costs
        // its own decoded size first — repeatable at line rate. The encoded
        // length is an exact function of the decoded length, so the declared
        // chunk size can be enforced on the string itself.
        if (typeof encoded !== 'string') {
            this.failures.abortTransfer(hash, `chunk ${index} payload is not a string`);
            return undefined;
        }
        if (encoded.length > assetTransferWire.base64LengthFor(manifest.chunkSize)) {
            this.failures.abortTransfer(
                hash,
                `chunk ${index} encodes more than the declared chunk size ${manifest.chunkSize}`
            );
            return undefined;
        }

        let data: Uint8Array;
        try {
            data = base64ToBytes(encoded);
        } catch {
            this.failures.abortTransfer(hash, `chunk ${index} is not valid base64`);
            return undefined;
        }

        // The encoded bound admits one trailing padding group, so the decoded
        // length is still checked exactly against the manifest.
        if (data.byteLength > manifest.chunkSize) {
            this.failures.abortTransfer(
                hash,
                `chunk ${index} is ${data.byteLength} bytes, over the declared chunk size ${manifest.chunkSize}`
            );
            return undefined;
        }
        return data;
    }

    private async handleDecodedChunk(context: DecodedChunk): Promise<void> {
        const { input, transfer, data } = context;
        const { hash, index } = input;
        const { manifest } = transfer;
        // Whether this chunk is new decides whether the stall clock restarts: a
        // duplicate is not progress, and re-arming on one lets a peer replaying
        // a single already-received index below the deadline pin the transfer —
        // and with it the hash's outstanding marker — for the whole session.
        const receivedBefore = transfer.receivedBitmap.size;
        if (transfer.receivedBitmap.has(index)) {
            return;
        }
        if (manifest.integrityVersion === ASSET_CHUNK_INTEGRITY_VERSION) {
            if (!(await this.verifyIntegrityChunk(context))) {
                return;
            }
        }
        transfer.chunks.set(index, data);
        transfer.receivedBitmap.add(index);
        const progressed = transfer.receivedBitmap.size > receivedBefore;

        this.state.callbacks.onProgress(hash, transfer.receivedBitmap.size, manifest.chunkCount);

        if (transfer.receivedBitmap.size === manifest.chunkCount) {
            this.completeIncomingTransfer(hash, transfer);
            return;
        }
        if (progressed) {
            // Progress: restart the no-progress clock against the next chunk.
            this.failures.armStallTimer(hash);
        }
    }

    private async verifyIntegrityChunk(context: DecodedChunk): Promise<boolean> {
        const { input, transfer, attempt, data } = context;
        const { hash, index } = input;
        const { manifest } = transfer;
        if (attempt.badIndices.has(index) && attempt.badIndices.get(index) !== input.repairSequence) {
            return false;
        }
        const expectedSize = Math.min(manifest.chunkSize, manifest.size - index * manifest.chunkSize);
        const digest = await assetTransferWire.hashBytes(data);
        if (!this.receive.attemptIsCurrent(hash, attempt) || this.state.incomingTransfers.get(hash) !== transfer) {
            return false;
        }
        if (
            data.byteLength !== expectedSize ||
            !assetTransferWire.isChunkDigest(input.digest) ||
            digest !== input.digest
        ) {
            this.requestChunkRepair(hash, index, transfer, attempt);
            return false;
        }
        if (!(await this.appendVerifiedChunk({ attempt, hash, index, data, digest }))) {
            return false;
        }
        if (!this.receive.attemptIsCurrent(hash, attempt)) {
            return false;
        }
        attempt.badIndices.delete(index);
        return true;
    }

    private async appendVerifiedChunk(input: AppendChunkInput): Promise<boolean> {
        const { attempt, hash, index, data, digest } = input;
        try {
            if (!attempt.journal) {
                throw new Error('Verified transfer has no resume journal');
            }
            const metadata = await this.state.resumeRepository.append(
                attempt.journal,
                index,
                data,
                digest,
                this.receive.resumeAuthority(hash, attempt)
            );
            this.receive.recordJournal(hash, attempt, metadata);
        } catch (error) {
            if (this.receive.attemptIsCurrent(hash, attempt)) {
                this.failures.abortTransfer(
                    hash,
                    `resume storage failed (${assetTransferWire.describeError(error)})`,
                    true
                );
            }
            return false;
        }
        return true;
    }

    private completeIncomingTransfer(hash: string, transfer: IncomingTransfer): void {
        // Completion is single-shot: the slot is released before the async
        // assembly is dispatched, so a duplicate completing chunk arriving
        // during the digest finds no transfer instead of launching a second
        // full-size reassembly. The captured `transfer` carries the chunks.
        this.failures.clearStallTimer(hash);
        this.state.incomingTransfers.delete(hash);
        const attempt = this.state.receiveAttempts.get(hash);
        if (attempt) {
            attempt.assembling = true;
            attempt.partial = transfer;
            void this.receive.assembleAsset(hash, transfer, attempt);
        }
    }

    private requestChunkRepair(hash: string, index: number, transfer: IncomingTransfer, attempt: ReceiveAttempt): void {
        if (attempt.repairSequence >= ASSET_REQUEST_MAX_ATTEMPTS) {
            this.failures.abortTransfer(hash, `chunk ${index} failed its integrity check repeatedly`, true);
            return;
        }
        const sequence = ++attempt.repairSequence;
        attempt.badIndices.set(index, sequence);
        for (const pending of attempt.badIndices.keys()) {
            attempt.badIndices.set(pending, sequence);
        }
        // A local transport can deliver the repair before this handler returns.
        // Its reservation must survive the rejected frame's finalizer.
        transfer.pendingIndices.delete(index);
        void this.state.peerManager
            .sendCrdtSync({
                peerId: transfer.peerId,
                message: {
                    type: 'crdt-sync',
                    docId: DOC_ID_ASSET,
                    data: JSON.stringify({
                        type: 'asset.request',
                        hash,
                        missingChunks: [...attempt.badIndices.keys()],
                        attemptToken: attempt.token,
                        integrityVersion: ASSET_CHUNK_INTEGRITY_VERSION,
                        repairSequence: sequence,
                    } satisfies AssetControlMessage),
                },
            })
            .catch((error: unknown) => {
                if (this.receive.attemptIsCurrent(hash, attempt)) {
                    this.failures.abortTransfer(
                        hash,
                        `chunk repair request failed (${assetTransferWire.describeError(error)})`,
                        true
                    );
                }
            });
    }

    private shouldIgnoreManifest(manifest: AssetManifest): boolean {
        // Already have the asset — nothing to fetch.
        if (this.localAssets.hasAsset(manifest.hash)) {
            return true;
        }

        // Ignore manifests for hashes this peer never requested. An incoming
        // manifest must answer an outstanding requestAsset, otherwise a remote
        // peer could spin up an arbitrary number of transfer slots we never
        // asked for (unsolicited-manifest memory DoS).
        if (!this.state.requestedHashes.has(manifest.hash)) {
            return true;
        }

        // First-responder-wins: once a transfer is in flight for this hash, the
        // chosen manifest is locked in and later manifests (from other peers)
        // are ignored. Without this, every peer's manifest would overwrite the
        // slot and reset progress, fanning out the transfer to O(N) responders.
        if (this.state.incomingTransfers.has(manifest.hash)) {
            return true;
        }

        return false;
    }

    private handleManifest(peerId: PeerId, manifest: AssetManifest, attemptToken?: string): void {
        if (this.state.disposed) {
            return;
        }
        const attempt = this.state.receiveAttempts.get(manifest.hash);
        if (!attempt || !attemptAcceptsManifest(attempt, attemptToken)) {
            return;
        }
        if (this.shouldIgnoreManifest(manifest)) {
            return;
        }

        // The outstanding marker stays until the transfer terminates (see
        // `requestedHashes`); duplicate and stale manifests are already excluded
        // by the in-flight check above.
        const partial = attempt.partial;
        if (partial && !resumedPartialCompatible({ partial, peerId, attempt, manifest, attemptToken })) {
            // Retire the selective attempt before its ordinary budgeted failure.
            // The scheduler's next eligible request starts a full transfer.
            attempt.partial = undefined;
            this.failures.abortTransfer(manifest.hash, 'the resumed transfer requires a fresh full request');
            return;
        }
        attempt.partial = undefined;
        const transfer: IncomingTransfer = {
            manifest,
            peerId,
            attemptToken,
            chunks: partial?.chunks ?? new Map<number, Uint8Array>(),
            receivedBitmap: partial?.receivedBitmap ?? new Set<number>(),
            pendingIndices: new Map(),
        };
        this.state.incomingTransfers.set(manifest.hash, transfer);
        if (manifest.integrityVersion === ASSET_CHUNK_INTEGRITY_VERSION) {
            transfer.journalReady = this.beginJournalForManifest(manifest, attempt);
            void transfer.journalReady.catch(ignoreRejection);
        }

        // Progress: restart the no-progress clock against the first chunk.
        this.failures.armStallTimer(manifest.hash);
    }

    private async beginJournalForManifest(manifest: AssetManifest, attempt: ReceiveAttempt): Promise<void> {
        if (attempt.persistenceUnavailable) {
            throw new Error('Asset resume storage is unavailable; verified progress cannot be committed');
        }
        if (!attempt.journal) {
            const metadata = await this.state.resumeRepository.begin(
                manifest,
                attempt.token,
                this.receive.resumeAuthority(manifest.hash, attempt)
            );
            this.receive.recordJournal(manifest.hash, attempt, metadata);
        }
    }
}

function attemptAcceptsManifest(attempt: ReceiveAttempt, attemptToken: string | undefined): boolean {
    if (!attempt.requestIssued || attempt.assembling) {
        return false;
    }
    if (attemptToken !== undefined && attemptToken !== attempt.token) {
        return false;
    }
    return true;
}

function resumedPartialCompatible(input: ResumablePartialInput): boolean {
    if (input.attemptToken === undefined) {
        return false;
    }
    if (!input.attempt.restored && input.partial.peerId !== input.peerId) {
        return false;
    }
    if (!assetTransferWire.sameGeometry(input.partial.manifest, input.manifest)) {
        return false;
    }
    if (input.attempt.restored && input.manifest.integrityVersion !== ASSET_CHUNK_INTEGRITY_VERSION) {
        return false;
    }
    return true;
}
