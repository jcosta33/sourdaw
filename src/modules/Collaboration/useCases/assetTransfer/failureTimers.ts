import { logger } from '#/infra/logger/appLogger';

import { ASSET_REQUEST_MAX_ATTEMPTS, ASSET_REQUEST_RETRY_COOLDOWN_MS } from '../../models/CollaborationTypes';

import { type AssetTransferState, type IncomingTransfer, type ReceiveAttempt } from './transferState';

/**
 * How long a solicited transfer may go without progress before it is abandoned.
 *
 * The window covers both stalls with the same clock: waiting for the manifest
 * after a request, and waiting for the next chunk once chunks are flowing. A
 * transfer that never completes must release its partial state rather than pin
 * it for the rest of the session — the receiver has no other signal that the
 * sending peer died mid-stream.
 */
export const ASSET_TRANSFER_STALL_TIMEOUT_MS = 30_000;

/**
 * Settle a rejection the caller already reports through its own outcome, without
 * replacing that authoritative outcome with a cleanup diagnostic.
 */
export function ignoreRejection(error: unknown): undefined {
    void error;
    return undefined;
}

type AttemptCleanup = {
    attempt: ReceiveAttempt;
    partial: IncomingTransfer | undefined;
    pendingChunks: Promise<void> | undefined;
    retainPartial: boolean;
};

export class TransferFailureControl {
    private readonly state: AssetTransferState;

    constructor(state: AssetTransferState) {
        this.state = state;
    }

    /** Arm (or re-arm) the no-progress deadline for one outstanding hash. */
    armStallTimer(hash: string): void {
        if (this.state.disposed) {
            return;
        }
        this.clearStallTimer(hash);
        this.state.stallTimers.set(
            hash,
            setTimeout(() => {
                this.state.stallTimers.delete(hash);
                this.abortTransfer(hash, 'the sending peer stopped responding', true);
            }, ASSET_TRANSFER_STALL_TIMEOUT_MS)
        );
    }

    clearStallTimer(hash: string): void {
        const timer = this.state.stallTimers.get(hash);
        if (timer !== undefined) {
            clearTimeout(timer);
            this.state.stallTimers.delete(hash);
        }
    }

    /**
     * End a solicited transfer that cannot complete: release its partial chunks
     * and its outstanding marker, then report the failure.
     *
     * Releasing the marker is the recovery seam — the hash becomes requestable
     * again, so one hostile or dead first-responder no longer makes the asset
     * permanently unfetchable for the rest of the session. Reporting is the
     * user-facing seam: an abandoned transfer used to be a `logger.warn` and
     * nothing else, leaving clips silently unplayable.
     *
     * Failure recovery is rate-limited: a failure arms a cooldown and spends
     * one of the hash's attempts. Its caller is the per-tick scheduler, so an
     * uncooled re-open turns every immediately-aborting failure class into a
     * request/abort loop at peer-RTT speed.
     */
    abortTransfer(
        hash: string,
        reason: string,
        retainPartial = false,
        outcome: 'failure' | 'cancelled' = 'failure'
    ): void {
        if (this.state.disposed) {
            return;
        }
        this.clearStallTimer(hash);
        const attempt = this.state.receiveAttempts.get(hash);
        const partial = this.state.incomingTransfers.get(hash) ?? attempt?.partial;
        const pendingChunks = this.state.chunkTails.get(hash);
        this.state.receiveAttempts.delete(hash);
        const wasOutstanding = this.state.requestedHashes.delete(hash);
        const wasInFlight = this.state.incomingTransfers.delete(hash);
        this.state.chunkTails.delete(hash);
        if (!wasOutstanding && !wasInFlight) {
            return;
        }

        if (outcome === 'failure') {
            this.recordFailureAttempt(hash);
        }
        if (retainPartial) {
            this.retainPartialTransfer(hash, partial);
        }
        if (attempt) {
            this.scheduleAttemptCleanup(hash, { attempt, partial, pendingChunks, retainPartial });
        }
        if (outcome === 'failure') {
            this.reportTransferFailure(hash, reason);
        }
    }

    private reportTransferFailure(hash: string, reason: string): void {
        logger.warn(`[AssetTransfer] Transfer for ${hash} aborted: ${reason}`);
        let disposition: 'cooldown' | 'abandoned' = 'cooldown';
        if (this.state.abandonedHashes.has(hash)) {
            disposition = 'abandoned';
        }
        this.state.callbacks.onTransferFailed(hash, reason, disposition);
    }

    /** Explicit cancellation deletes its exact generation without changing peer failures or reporting one. */
    async cancelAssetRequest(hash: string): Promise<void> {
        if (this.state.disposed) {
            return;
        }
        const knownJournal = this.state.journalByHash.get(hash);
        const pending = this.state.cleanupByHash.get(hash);
        const repository = this.state.resumeRepository;
        const active = this.state.receiveAttempts.has(hash);
        this.abortTransfer(hash, 'the asset request was cancelled', false, 'cancelled');
        if (active) {
            await this.state.cleanupByHash.get(hash);
            return;
        }
        const retained = this.state.retainedTransfers.get(hash);
        if (retained) {
            clearTimeout(retained.timer);
            this.state.retainedTransfers.delete(hash);
        }
        const journal = (await pending) ?? knownJournal;
        if (journal) {
            await repository.remove(journal);
            if (this.state.journalByHash.get(hash) === journal) {
                this.state.journalByHash.delete(hash);
            }
        }
    }

    private recordFailureAttempt(hash: string): void {
        const attempts = (this.state.failedAttempts.get(hash) ?? 0) + 1;
        this.state.failedAttempts.set(hash, attempts);
        if (attempts >= ASSET_REQUEST_MAX_ATTEMPTS) {
            this.state.abandonedHashes.add(hash);
            this.state.retryNotBefore.delete(hash);
        } else {
            this.state.retryNotBefore.set(hash, Date.now() + ASSET_REQUEST_RETRY_COOLDOWN_MS);
        }
    }

    private retainPartialTransfer(hash: string, partial: IncomingTransfer | undefined): void {
        if (!partial?.attemptToken || this.state.abandonedHashes.has(hash) || partial.chunks.size === 0) {
            return;
        }
        const timer = setTimeout(() => {
            this.state.retainedTransfers.delete(hash);
        }, ASSET_REQUEST_RETRY_COOLDOWN_MS + ASSET_TRANSFER_STALL_TIMEOUT_MS);
        this.state.retainedTransfers.set(hash, { transfer: partial, timer });
    }

    private scheduleAttemptCleanup(hash: string, pendingCleanup: AttemptCleanup): void {
        const { attempt, partial, pendingChunks, retainPartial } = pendingCleanup;
        const repository = this.state.resumeRepository;
        const cleanup = (async () => {
            // Local file I/O starts only after the journal is known, and
            // cannot write progress after cancellation invalidates this attempt.
            if (!attempt.localLookupInProgress) {
                await attempt.recovery;
            }
            await partial?.journalReady?.catch(ignoreRejection);
            await pendingChunks?.catch(ignoreRejection);
            const journal = attempt.journal;
            if (!retainPartial && journal) {
                await repository.remove(journal);
                const known = this.state.journalByHash.get(hash);
                if (known?.writerId === journal.writerId && known.generation === journal.generation) {
                    this.state.journalByHash.delete(hash);
                }
            }
            return journal;
        })();
        this.state.cleanupByHash.set(hash, cleanup);
        const settle = () => {
            if (this.state.cleanupByHash.get(hash) === cleanup) {
                this.state.cleanupByHash.delete(hash);
            }
        };
        void cleanup.then(settle, settle);
        void cleanup.catch((error: unknown) => {
            // Cleanup may finish after a successor request or owner takes over.
            // Its diagnostic must not replace the transfer's authoritative outcome.
            logger.warn('[AssetTransfer] Resume cleanup remains pending:', error);
        });
    }
}
