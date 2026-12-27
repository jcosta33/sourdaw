import { getLevainPortCloseSignal, levainPortCloseReason } from '#/infra/audioWorklet/levainPortLifetime';

import { getProcessorEndedError } from './getProcessorEndedError';
import { isRecord } from './isRecord';
import { sampleBankFailure } from './sampleBankFailure';

export type UploadDecision = { uploadRequired: boolean; ownerLoadToken?: number };

export type SampleBankHandshake = {
    uploadRequired: Promise<UploadDecision>;
    completed: Promise<void>;
    /** Request cancellation; true when retirement is safe to request. */
    cancel: () => boolean;
    /**
     * Tell the handshake that `commitSampleBank` has been posted for this load —
     * the point from which the worklet may commit the bank before it ever
     * sees a later abort. Must be called right after that `postMessage`, and
     * only then: see `onAbort`'s use of the flag it sets.
     */
    markCommitPosted: () => void;
};

type OwnerLoadTokenParse = { valid: false } | { valid: true; ownerLoadToken?: number };

function parseOwnerLoadToken(value: unknown, uploadRequired: boolean, loadToken: number): OwnerLoadTokenParse {
    if (value === undefined) {
        return { valid: true };
    }
    if (typeof value !== 'number') {
        return { valid: false };
    }
    if (uploadRequired || !Number.isSafeInteger(value) || value <= 0 || value === loadToken) {
        return { valid: false };
    }
    return { valid: true, ownerLoadToken: value };
}

type HandshakeSettlement = {
    uploadRequired: Promise<UploadDecision>;
    completed: Promise<void>;
    resolveUpload: (decision: UploadDecision) => void;
    rejectUpload: (error: Error) => void;
    resolveCompleted: () => void;
    rejectCompleted: (error: Error) => void;
};

function createHandshakeSettlement(): HandshakeSettlement {
    const upload = Promise.withResolvers<UploadDecision>();
    const completion = Promise.withResolvers<void>();
    const uploadRequired = upload.promise;
    const completed = completion.promise;
    // A superseded or failed load can settle these before its loader awaits
    // them: observe that rejection here while the same promises still reject
    // to any caller that awaits them.
    void uploadRequired.catch(() => {});
    void completed.catch(() => {});
    return {
        uploadRequired,
        completed,
        resolveUpload: upload.resolve,
        rejectUpload: upload.reject,
        resolveCompleted: completion.resolve,
        rejectCompleted: completion.reject,
    };
}

class SampleBankHandshakeProtocol implements SampleBankHandshake {
    readonly uploadRequired: Promise<UploadDecision>;
    readonly completed: Promise<void>;

    private readonly nodePort: MessagePort;
    private readonly loadToken: number;
    private readonly signal: AbortSignal | undefined;
    private readonly portClosed: AbortSignal;

    private uploadSettled = false;
    private completedSettled = false;
    // Set once `commitSampleBank` has been posted for this load (see
    // `markCommitPosted`) — from that point the worklet may already be
    // committing, so `onAbort` stops settling this handshake locally.
    private commitPosted = false;
    private bankRetired = false;
    // Set once `onAbort` has deferred to the worklet instead of rejecting
    // locally, so a later `sampleBankError` for this token is known to be the
    // abort's own answer (reject with the abort's reason) rather than an
    // unrelated commit failure (reject with the worklet's own message).
    private awaitingWorkletAfterAbort = false;
    // A failed post does not establish that the port or processor ended.
    private abortPosted = true;

    private resolveUpload: (decision: UploadDecision) => void;
    private rejectUpload: (error: Error) => void;
    private resolveCompleted: () => void;
    private rejectCompleted: (error: Error) => void;

    constructor(nodePort: MessagePort, loadToken: number, signal?: AbortSignal) {
        this.nodePort = nodePort;
        this.loadToken = loadToken;
        this.signal = signal;
        this.portClosed = getLevainPortCloseSignal(nodePort);

        const settlement = createHandshakeSettlement();
        this.uploadRequired = settlement.uploadRequired;
        this.completed = settlement.completed;
        this.resolveUpload = settlement.resolveUpload;
        this.rejectUpload = settlement.rejectUpload;
        this.resolveCompleted = settlement.resolveCompleted;
        this.rejectCompleted = settlement.rejectCompleted;

        nodePort.addEventListener('message', this.onMessage);
        this.portClosed.addEventListener('abort', this.onPortClosed, { once: true });
        if (this.portClosed.aborted) {
            this.onPortClosed();
        }
        signal?.addEventListener('abort', this.onAbort, { once: true });
        if (signal?.aborted) {
            this.onAbort();
        }
    }

    private cleanup(): void {
        this.nodePort.removeEventListener('message', this.onMessage);
        this.signal?.removeEventListener('abort', this.onAbort);
        this.portClosed.removeEventListener('abort', this.onPortClosed);
    }

    private onPortClosed = (): void => {
        this.reject(levainPortCloseReason(this.portClosed));
    };

    private resolveAbortReason(): Error {
        const reason: unknown = this.signal?.reason;
        return reason instanceof Error ? reason : new DOMException('Levain sample-bank load aborted', 'AbortError');
    }

    private reject(error: Error): void {
        if (!this.uploadSettled) {
            this.uploadSettled = true;
            this.rejectUpload(error);
        }
        if (!this.completedSettled) {
            this.completedSettled = true;
            this.rejectCompleted(error);
        }
        this.cleanup();
    }

    private settleUploadDecision(message: Record<string, unknown>, uploadRequired: boolean): void {
        const owner = parseOwnerLoadToken(message.ownerLoadToken, uploadRequired, this.loadToken);
        if (!owner.valid) {
            this.reject(new Error('Levain processor returned an invalid shared bank owner load token'));
            return;
        }
        this.uploadSettled = true;
        this.resolveUpload({ uploadRequired, ownerLoadToken: owner.ownerLoadToken });
    }

    private handleSampleBankLoaded(): void {
        if (!this.uploadSettled) {
            this.reject(new Error('Levain processor committed a sample bank before its upload decision'));
            return;
        }
        if (!this.completedSettled) {
            this.completedSettled = true;
            this.resolveCompleted();
            this.cleanup();
        }
    }

    private handleSampleBankError(message: Record<string, unknown>): void {
        if (this.commitPosted) {
            this.bankRetired = true;
        }
        if (this.awaitingWorkletAfterAbort) {
            // This load's own abort matched a still-pending token on the
            // worklet (levainProcessor.ts `abortSampleBank` case,
            // ~:513-517 — `_rejectBankLoad`, ~:365-376) and lost the race
            // to a commit; report the abort itself rather than the
            // worklet's generic wording.
            this.reject(this.resolveAbortReason());
            return;
        }
        this.reject(sampleBankFailure(message));
    }

    private onMessage = (event: MessageEvent<unknown>): void => {
        const message = event.data;
        if (!isRecord(message)) {
            return;
        }
        const processorError = getProcessorEndedError(message);
        if (processorError) {
            this.reject(processorError);
            return;
        }
        if (message.loadToken !== this.loadToken) {
            return;
        }
        if (message.type === 'sampleBankUploadDecision' && typeof message.uploadRequired === 'boolean') {
            if (!this.uploadSettled) {
                this.settleUploadDecision(message, message.uploadRequired);
            }
            return;
        }
        if (message.type === 'sampleBankLoaded') {
            this.handleSampleBankLoaded();
            return;
        }
        if (message.type === 'sampleBankError') {
            this.handleSampleBankError(message);
        }
    };

    private onAbort = (): void => {
        if (this.uploadSettled && this.completedSettled) {
            return;
        }
        let posted = true;
        if (this.portClosed.aborted) {
            this.abortPosted = false;
            this.reject(levainPortCloseReason(this.portClosed));
            return;
        }
        try {
            this.nodePort.postMessage({ type: 'abortSampleBank', loadToken: this.loadToken });
        } catch {
            // A failed post is not evidence that earlier messages were lost.
            posted = false;
            this.abortPosted = false;
        }
        if (this.commitPosted) {
            // Once `commitSampleBank` is posted the worklet may already be
            // committing: `_commitSampleBank`/`_completeSampleBankLoad`
            // (levainProcessor.ts) clear `_bankLoadToken` and reply before
            // this `abortSampleBank` is even dispatched, and a matched abort
            // that lands after commit is already a no-op there too. Settling this promise
            // locally now could report a rejection for a bank the engine goes
            // on to commit, so only the worklet's own terminal answer —
            // `sampleBankLoaded` (resolve), or `sampleBankError`/`error`/
            // `disposed` (reject, all handled above) — may settle it from
            // here on.
            this.awaitingWorkletAfterAbort = posted;
            return;
        }
        this.reject(this.resolveAbortReason());
    };

    cancel(): boolean {
        this.onAbort();
        return this.abortPosted || this.bankRetired;
    }

    markCommitPosted(): void {
        this.commitPosted = true;
    }
}

export function createSampleBankHandshake(
    nodePort: MessagePort,
    loadToken: number,
    signal?: AbortSignal
): SampleBankHandshake {
    return new SampleBankHandshakeProtocol(nodePort, loadToken, signal);
}
