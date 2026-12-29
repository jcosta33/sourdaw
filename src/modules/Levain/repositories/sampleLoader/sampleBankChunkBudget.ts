import { getLevainPortCloseSignal, levainPortCloseReason } from '#/infra/audioWorklet/levainPortLifetime';
import { LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT } from '#/infra/audioWorklet/levainSampleChunk';
import { raceAbortSignal } from '#/infra/audioWorklet/raceAbortSignal';

import { getProcessorEndedError } from './getProcessorEndedError';
import { isRecord } from './isRecord';
import { sampleBankFailure } from './sampleBankFailure';

export type ChunkReservation =
    | { kind: 'sample'; sampleId: number; floatOffset: number }
    | { kind: 'zone'; table: 'lut' | 'arena'; start: number }
    | { kind: 'descriptor'; start: number };

export type ChunkPacer = {
    /** Resolve when a chunk may be posted; reject if the load was aborted, the worklet refused it or the processor ended. */
    reserve: (reservation: ChunkReservation) => Promise<(send: () => void) => void>;
    hasOutstandingZoneChunks: () => boolean;
    /**
     * Aborts, with the error, once the worklet refuses the load, the processor
     * ends or the pacer is disposed: no answer will come for anything the load
     * stages after that, so a wait outside the pacer (the zone-table build)
     * stops on it too.
     */
    stopped: AbortSignal;
    /**
     * The load is over. Its unacknowledged chunks are still queued on the
     * worklet's port, ahead of any abort, so it keeps their credits until the
     * worklet has passed them (see `createChunkPacer`) or its lifetime ends.
     */
    dispose: () => void;
    allowRetirement: () => void;
};

type BudgetWaiter = { resolve: (granted: boolean) => void; granted: boolean };

/**
 * The credits that bound every Levain chunk upload on this main-thread realm.
 * All Levain processors of one `AudioContext` share one worklet render thread,
 * and devices load in parallel, so a per-load limit would let N loads queue N
 * times the limit on that thread. The loader cannot derive a context from the
 * `MessagePort` it is handed, so this one budget covers every context in the
 * realm: the app has exactly one live context, and an offline render's loads
 * only share it conservatively (they queue behind each other, they never get
 * more than the limit).
 *
 * A credit is held from posting a chunk until the worklet acknowledges it. A
 * load that ends with chunks unacknowledged (aborted, failed) keeps those
 * credits: transferred chunks may still hold buffers while queued ahead of
 * abort and release. The worklet may process them before abort, while a
 * refusal can leave later queued chunks with no ACK. Credits return one per
 * acknowledgement, and all at once at the ordered retired-bank release fence,
 * or when the port is closed or the processor ends. Waiters are served first
 * come, first served: a returned credit goes straight to the oldest waiter,
 * and a new reservation never takes a free credit past a queue.
 */
const chunkBudget = { credits: LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT, waiters: [] as BudgetWaiter[] };

function giveBackChunkCredit(): void {
    const next = chunkBudget.waiters.shift();
    if (next) {
        next.granted = true;
        next.resolve(true);
        return;
    }
    chunkBudget.credits += 1;
}

/** Take `waiter` out of the queue; false when it was already served. */
function withdrawFromChunkBudget(waiter: BudgetWaiter): boolean {
    const index = chunkBudget.waiters.indexOf(waiter);
    if (index === -1) {
        return false;
    }
    chunkBudget.waiters.splice(index, 1);
    return true;
}

export type CreateChunkPacerInput = {
    nodePort: MessagePort;
    loadToken: number;
    signal: AbortSignal | undefined;
    onSampleActivity: () => void;
    onDescriptorActivity: () => void;
    onZoneActivity: () => void;
};

type ChunkWrittenMessage = Record<string, unknown> & {
    type: 'sampleChunkWritten' | 'zoneTableChunkWritten' | 'zoneDescriptorChunkWritten';
};

function isChunkWrittenMessage(message: Record<string, unknown>): message is ChunkWrittenMessage {
    return (
        message.type === 'sampleChunkWritten' ||
        message.type === 'zoneTableChunkWritten' ||
        message.type === 'zoneDescriptorChunkWritten'
    );
}

function reservationMatches(reservation: ChunkReservation, message: ChunkWrittenMessage): boolean {
    if (message.type === 'sampleChunkWritten') {
        return (
            reservation.kind === 'sample' &&
            reservation.sampleId === message.sampleId &&
            reservation.floatOffset === message.floatOffset
        );
    }
    if (message.type === 'zoneDescriptorChunkWritten') {
        return reservation.kind === 'descriptor' && reservation.start === message.start;
    }
    return reservation.kind === 'zone' && reservation.table === message.table && reservation.start === message.start;
}

class LoadChunkPacer implements ChunkPacer {
    private readonly nodePort: MessagePort;
    private readonly loadToken: number;
    private readonly signal: AbortSignal | undefined;
    private readonly onSampleActivity: () => void;
    private readonly onDescriptorActivity: () => void;
    private readonly onZoneActivity: () => void;
    private readonly portClosed: AbortSignal;
    private readonly stop = new AbortController();

    private readonly held: ChunkReservation[] = [];
    private failure: Error | null = null;
    private queued: BudgetWaiter | null = null;
    private ended = false;
    private retirementRequested = false;

    constructor(input: CreateChunkPacerInput) {
        this.nodePort = input.nodePort;
        this.loadToken = input.loadToken;
        this.signal = input.signal;
        this.onSampleActivity = input.onSampleActivity;
        this.onDescriptorActivity = input.onDescriptorActivity;
        this.onZoneActivity = input.onZoneActivity;
        this.portClosed = getLevainPortCloseSignal(input.nodePort);

        this.nodePort.addEventListener('message', this.onMessage);
        this.portClosed.addEventListener('abort', this.onPortClosed, { once: true });
        if (this.portClosed.aborted) {
            this.onPortClosed();
        }
    }

    get stopped(): AbortSignal {
        return this.stop.signal;
    }

    private stopListeningWhenDone(): void {
        if (this.ended && this.held.length === 0) {
            this.nodePort.removeEventListener('message', this.onMessage);
            this.portClosed.removeEventListener('abort', this.onPortClosed);
        }
    }

    private onPortClosed = (): void => {
        this.fail(levainPortCloseReason(this.portClosed));
        this.passedAllChunks();
    };

    private fail(error: Error): void {
        this.failure ??= error;
        this.stop.abort(this.failure);
        if (this.queued && withdrawFromChunkBudget(this.queued)) {
            this.queued.resolve(false);
        }
    }

    private passedAllChunks(): void {
        while (this.held.length > 0) {
            this.held.pop();
            giveBackChunkCredit();
        }
        this.stopListeningWhenDone();
    }

    private throwIfStopped(): void {
        if (this.failure) {
            throw this.failure;
        }
        this.signal?.throwIfAborted();
    }

    private reportActivity(reservation: ChunkReservation | undefined): void {
        if (reservation?.kind === 'sample') {
            this.onSampleActivity();
            return;
        }
        if (reservation?.kind === 'descriptor') {
            this.onDescriptorActivity();
            return;
        }
        if (reservation?.kind === 'zone') {
            this.onZoneActivity();
        }
    }

    private handleChunkWritten(message: ChunkWrittenMessage): void {
        const index = this.held.findIndex((reservation) => reservationMatches(reservation, message));
        if (index === -1) {
            this.stopListeningWhenDone();
            return;
        }
        const reservation = this.held.splice(index, 1)[0];
        if (!this.ended && !this.failure && !this.signal?.aborted) {
            this.reportActivity(reservation);
        }
        giveBackChunkCredit();
        this.stopListeningWhenDone();
    }

    private onMessage = (event: MessageEvent<unknown>): void => {
        const message = event.data;
        if (!isRecord(message)) {
            return;
        }
        const processorError = getProcessorEndedError(message);
        if (processorError) {
            this.fail(processorError);
            this.passedAllChunks();
            return;
        }
        if (message.loadToken !== this.loadToken) {
            return;
        }
        if (isChunkWrittenMessage(message)) {
            this.handleChunkWritten(message);
            return;
        }
        if (message.type === 'sampleBankError') {
            this.fail(sampleBankFailure(message));
            return;
        }
        if (message.type === 'retiredBankReleased' && this.retirementRequested) {
            this.passedAllChunks();
        }
    };

    private sender(reservation: ChunkReservation): (send: () => void) => void {
        return (send) => {
            try {
                this.throwIfStopped();
                send();
            } catch (error) {
                const index = this.held.indexOf(reservation);
                if (index !== -1) {
                    this.held.splice(index, 1);
                    giveBackChunkCredit();
                    this.stopListeningWhenDone();
                }
                throw error;
            }
        };
    }

    async reserve(reservation: ChunkReservation): Promise<(send: () => void) => void> {
        this.throwIfStopped();
        if (chunkBudget.credits > 0 && chunkBudget.waiters.length === 0) {
            chunkBudget.credits -= 1;
            this.held.push(reservation);
            return this.sender(reservation);
        }
        const answered = Promise.withResolvers<boolean>();
        const waiter: BudgetWaiter = { resolve: answered.resolve, granted: false };
        this.queued = waiter;
        chunkBudget.waiters.push(waiter);
        try {
            const granted = await raceAbortSignal(answered.promise, this.signal);
            if (!granted) {
                throw this.failure ?? new Error('Levain sample upload stopped waiting for a chunk credit');
            }
            this.throwIfStopped();
        } catch (error) {
            // A load can end after a credit was handed over but before this
            // continuation used it. Pass that unused credit on exactly once.
            // A waiter a failure removed was handed none, so it has nothing to pass on.
            if (!withdrawFromChunkBudget(waiter) && waiter.granted) {
                giveBackChunkCredit();
            }
            throw error;
        } finally {
            this.queued = null;
        }
        this.held.push(reservation);
        return this.sender(reservation);
    }

    hasOutstandingZoneChunks(): boolean {
        return this.held.some((reservation) => reservation.kind === 'zone' || reservation.kind === 'descriptor');
    }

    allowRetirement(): void {
        this.retirementRequested = true;
    }

    dispose(): void {
        this.ended = true;
        this.fail(new Error('Levain sample upload ended'));
        this.stopListeningWhenDone();
    }
}

/**
 * Hold a load to the shared `chunkBudget` of `LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT`
 * chunks the worklets have not yet acknowledged with `sampleChunkWritten` or,
 * for a zone-table chunk, `zoneTableChunkWritten`.
 * A wait ends on a credit, and just as promptly on the abort signal, a
 * `sampleBankError` for this load, or the processor's `error`/`disposed`: a
 * processor that stops answering must not leave the load waiting for an
 * acknowledgement that will never come. Messages carrying another load's
 * token are not this load's to act on. A load makes its pacer before it posts
 * `beginSampleBank`, whatever its role, so the pacer hears every answer to it.
 *
 * The pacer outlives its load while it still holds credits. The worklet reads
 * its port in order. A matching acknowledgement returns its own chunk credit;
 * a refusal can precede later queued chunks and returns no remaining credits.
 * The ordered retirement reply, processor end or port closure returns the rest.
 */
export function createChunkPacer(input: CreateChunkPacerInput): ChunkPacer {
    return new LoadChunkPacer(input);
}
