import { getLevainPortCloseSignal, levainPortCloseReason } from '#/infra/audioWorklet/levainPortLifetime';
import { LEVAIN_SAMPLE_CHUNK_FLOATS, LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT } from '#/infra/audioWorklet/levainSampleChunk';
import { LEVAIN_ZONE_DESCRIPTOR_CHUNK_SIZE } from '#/infra/audioWorklet/levainZoneDescriptorChunk';
import { LEVAIN_ZONE_TABLE_CHUNK_ENTRIES } from '#/infra/audioWorklet/levainZoneTableChunk';
import { raceAbortSignal } from '#/infra/audioWorklet/raceAbortSignal';
import { logger } from '#/infra/logger/appLogger';

import { decodedBankResource } from './decodedBankResource';
import { describeZoneDescriptor } from './describeZoneDescriptor';
import { type SampleLodConfig } from './helpers';
import { SharedBankOwnerEndedError } from './sharedBankOwnerEnded';

import type { LevainZoneDescriptor } from '#/infra/audioWorklet/levainZoneDescriptorChunk';
import type { DecodedBank, DecodedBankLease } from './createDecodedBankResource';

export type { ManifestArticulation, ManifestZone, SampleManifest } from './sampleManifest';

export const DEFAULT_LOD: SampleLodConfig = {
    maxMics: 0,
    maxRoundRobins: 0,
};

let bankLoadSequence = 0;

type UploadDecision = { uploadRequired: boolean; ownerLoadToken?: number };
type SharedShipment = { bankKey: string; group: symbol };
// Tokens never repeat across ports or live/offline realms. A processor names
// its actual owner; matching the decoded publication then authenticates the PCM.
const sharedShipments = new Map<number, SharedShipment>();

type SampleBankHandshake = {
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

/** One zone's place in the lookup tables, numbered as its descriptor is. */
export type LevainZoneSpan = {
    zoneId: number;
    articulationId: number;
    micId: number;
    loKey: number;
    hiKey: number;
    loVel: number;
    hiVel: number;
    isRelease?: boolean;
};

/** The LUT as interleaved (offset, count) words, and the arena of zone ids it indexes. */
export type LevainZoneTables = { lut: Uint32Array; arena: Uint32Array };

/**
 * Computes a bank's zone tables away from the render thread (in production, a
 * Worker running its own daw-dsp instance). Rejects when the build fails, and
 * at once on `signal`.
 */
export type LevainZoneTableBuilder = (
    request: {
        zones: readonly LevainZoneSpan[];
        numArticulations: number;
        numMics: number;
        velocityFallback?: boolean;
    },
    signal?: AbortSignal
) => Promise<LevainZoneTables>;

function allocateBankLoadToken(): number {
    if (bankLoadSequence >= Number.MAX_SAFE_INTEGER) {
        throw new Error('Levain sample-bank load token capacity exhausted');
    }
    bankLoadSequence += 1;
    return bankLoadSequence;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

/** The worklet's own end-of-life messages: `error` after a fault, `disposed` after teardown. */
function isProcessorEnd(message: Record<string, unknown>): boolean {
    return message.type === 'disposed' || message.type === 'error';
}

function processorEndedError(message: Record<string, unknown>): Error {
    const detail = typeof message.message === 'string' ? `: ${message.message}` : '';
    return new Error(`Levain processor ended during sample-bank loading${detail}`);
}

/** The worklet's refusal of a load; `ownerEnded` marks a follower failed only because the load it waited on ended. */
function sampleBankFailure(message: Record<string, unknown>): Error {
    const detail = typeof message.message === 'string' ? `: ${message.message}` : '';
    const text = `Levain sample-bank load failed${detail}`;
    return message.ownerEnded === true ? new SharedBankOwnerEndedError(text) : new Error(text);
}

function createSampleBankHandshake(
    nodePort: MessagePort,
    loadToken: number,
    signal?: AbortSignal
): SampleBankHandshake {
    const portClosed = getLevainPortCloseSignal(nodePort);
    function ignoreUploadDecision(_decision: UploadDecision): void {}
    function ignoreError(_error: Error): void {}
    function ignoreCompletion(): void {}

    let uploadSettled = false;
    let completedSettled = false;
    // Set once `commitSampleBank` has been posted for this load (see
    // `markCommitPosted`) — from that point the worklet may already be
    // committing, so `onAbort` stops settling this handshake locally.
    let commitPosted = false;
    let bankRetired = false;
    // Set once `onAbort` has deferred to the worklet instead of rejecting
    // locally, so a later `sampleBankError` for this token is known to be the
    // abort's own answer (reject with the abort's reason) rather than an
    // unrelated commit failure (reject with the worklet's own message).
    let awaitingWorkletAfterAbort = false;
    let resolveUpload = ignoreUploadDecision;
    let rejectUpload = ignoreError;
    let resolveCompleted = ignoreCompletion;
    let rejectCompleted = ignoreError;

    const uploadRequired = new Promise<UploadDecision>((resolve, reject) => {
        resolveUpload = resolve;
        rejectUpload = reject;
    });
    const completed = new Promise<void>((resolve, reject) => {
        resolveCompleted = resolve;
        rejectCompleted = reject;
    });
    void uploadRequired.catch(() => {});
    void completed.catch(() => {});

    function cleanup(): void {
        nodePort.removeEventListener('message', onMessage);
        signal?.removeEventListener('abort', onAbort);
        portClosed.removeEventListener('abort', onPortClosed);
    }
    function onPortClosed(): void {
        reject(levainPortCloseReason(portClosed));
    }
    function resolveAbortReason(): Error {
        const reason: unknown = signal?.reason;
        return reason instanceof Error ? reason : new DOMException('Levain sample-bank load aborted', 'AbortError');
    }
    function reject(error: Error): void {
        if (!uploadSettled) {
            uploadSettled = true;
            rejectUpload(error);
        }
        if (!completedSettled) {
            completedSettled = true;
            rejectCompleted(error);
        }
        cleanup();
    }
    function onMessage(event: MessageEvent<unknown>): void {
        const message = event.data;
        if (!isRecord(message)) {
            return;
        }
        if (isProcessorEnd(message)) {
            reject(processorEndedError(message));
            return;
        }
        if (message.loadToken !== loadToken) {
            return;
        }
        if (message.type === 'sampleBankUploadDecision' && typeof message.uploadRequired === 'boolean') {
            if (!uploadSettled) {
                const ownerLoadToken = message.ownerLoadToken;
                if (
                    ownerLoadToken !== undefined &&
                    (message.uploadRequired ||
                        typeof ownerLoadToken !== 'number' ||
                        !Number.isSafeInteger(ownerLoadToken) ||
                        ownerLoadToken <= 0 ||
                        ownerLoadToken === loadToken)
                ) {
                    reject(new Error('Levain processor returned an invalid shared bank owner load token'));
                    return;
                }
                uploadSettled = true;
                resolveUpload({ uploadRequired: message.uploadRequired, ownerLoadToken });
            }
            return;
        }
        if (message.type === 'sampleBankLoaded') {
            if (!uploadSettled) {
                reject(new Error('Levain processor committed a sample bank before its upload decision'));
                return;
            }
            if (!completedSettled) {
                completedSettled = true;
                resolveCompleted();
                cleanup();
            }
            return;
        }
        if (message.type === 'sampleBankError') {
            if (commitPosted) {
                bankRetired = true;
            }
            if (awaitingWorkletAfterAbort) {
                // This load's own abort matched a still-pending token on the
                // worklet (levainProcessor.ts `abortSampleBank` case,
                // ~:513-517 — `_rejectBankLoad`, ~:365-376) and lost the race
                // to a commit; report the abort itself rather than the
                // worklet's generic wording.
                reject(resolveAbortReason());
                return;
            }
            reject(sampleBankFailure(message));
        }
    }
    // A failed post does not establish that the port or processor ended.
    let abortPosted = true;
    function onAbort(): void {
        if (uploadSettled && completedSettled) {
            return;
        }
        let posted = true;
        if (portClosed.aborted) {
            abortPosted = false;
            reject(levainPortCloseReason(portClosed));
            return;
        }
        try {
            nodePort.postMessage({ type: 'abortSampleBank', loadToken });
        } catch {
            // A failed post is not evidence that earlier messages were lost.
            posted = false;
            abortPosted = false;
        }
        if (commitPosted) {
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
            awaitingWorkletAfterAbort = posted;
            return;
        }
        reject(resolveAbortReason());
    }

    nodePort.addEventListener('message', onMessage);
    portClosed.addEventListener('abort', onPortClosed, { once: true });
    if (portClosed.aborted) {
        onPortClosed();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
        onAbort();
    }

    return {
        uploadRequired,
        completed,
        cancel: () => {
            onAbort();
            return abortPosted || bankRetired;
        },
        markCommitPosted: () => {
            commitPosted = true;
        },
    };
}

/**
 * What a port's loads have in common. `tail` settles when the newest load that
 * registered is over, and every load registers before it posts
 * `beginSampleBank`, so a load that waits on `tail` waits for every load that
 * can still commit. A load is over when the worklet has given its terminal
 * answer for a bank that did not commit, or when the release loop of a bank
 * that did has finished. `processorEnded` keeps the first end-of-life message:
 * a processor that faulted or was disposed gives no later bank answer (a
 * disposed one posts nothing for a load's messages, a faulted one posts its
 * `error` again), so no later load can complete. ADR 0052's Message contract
 * tables every answer by state.
 */
type PortLoads = {
    tail: Promise<void>;
    processorEnded: Error | null;
};

const portLoads = new WeakMap<MessagePort, PortLoads>();

function portLoadsOf(nodePort: MessagePort): PortLoads {
    const known = portLoads.get(nodePort);
    if (known) {
        return known;
    }
    const created: PortLoads = { tail: Promise.resolve(), processorEnded: null };
    nodePort.addEventListener('message', (event: MessageEvent<unknown>) => {
        const message = event.data;
        if (isRecord(message) && isProcessorEnd(message)) {
            created.processorEnded ??= processorEndedError(message);
        }
    });
    portLoads.set(nodePort, created);
    return created;
}

/**
 * Ask the worklet to free the bank this load retired, one bounded step per
 * message, re-asking while it answers that more is left, then call `onOver`.
 * The retired bank is the one a commit displaced, or the staged bank an abort
 * discarded; neither the commit nor the abort frees anything, and the load
 * that started this does not wait on the loop: it has already settled. The
 * port delivers this after any `abortSampleBank` the load posted, so the
 * request always finds the bank retired. A closed port, or a processor that
 * has ended or ends meanwhile, stops the loop too: it gives no
 * `retiredBankReleased`, so no answer would come and every later load on the
 * port would wait for it.
 */
function releaseRetiredBank(
    nodePort: MessagePort,
    loads: PortLoads,
    loadToken: number,
    { onOver, canRequest = true }: { onOver: () => void; canRequest?: boolean }
): void {
    const portClosed = getLevainPortCloseSignal(nodePort);
    let stopped = false;
    function stop(): void {
        if (stopped) {
            return;
        }
        stopped = true;
        nodePort.removeEventListener('message', onMessage);
        portClosed.removeEventListener('abort', stop);
        onOver();
    }
    function request(): void {
        try {
            nodePort.postMessage({ type: 'releaseRetiredBank', loadToken });
        } catch (error) {
            // Keep the fence until an authoritative end, even if posting failed.
            logger.warn('Levain retired bank release post failed', error);
        }
    }
    function onMessage(event: MessageEvent<unknown>): void {
        const message = event.data;
        if (!isRecord(message)) {
            return;
        }
        if (isProcessorEnd(message)) {
            stop();
            return;
        }
        if (!canRequest || message.type !== 'retiredBankReleased' || message.loadToken !== loadToken) {
            return;
        }
        if (message.done === true) {
            stop();
            return;
        }
        request();
    }

    if (loads.processorEnded || portClosed.aborted) {
        onOver();
        return;
    }
    nodePort.addEventListener('message', onMessage);
    portClosed.addEventListener('abort', stop, { once: true });
    if (canRequest) {
        request();
    }
}

type ChunkReservation = { kind: 'sample'; sampleId: number } | { kind: 'zone' } | { kind: 'descriptor'; start: number };

type ChunkPacer = {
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
 * its port in order, so once the load's chunks are passed it answers the
 * token's `sampleBankError` (the abort's reply), or the `retiredBankReleased`
 * the loader asks for next. A refusal of an early chunk can precede later
 * queued chunks with no acknowledgements, so only the ordered release fence
 * or processor end hands back whatever is still held.
 */
function createChunkPacer(
    nodePort: MessagePort,
    loadToken: number,
    signal: AbortSignal | undefined,
    onSampleActivity: () => void,
    onDescriptorActivity: () => void,
    onZoneActivity: () => void
): ChunkPacer {
    const portClosed = getLevainPortCloseSignal(nodePort);
    const held: ChunkReservation[] = [];
    let failure: Error | null = null;
    let queued: BudgetWaiter | null = null;
    let ended = false;
    let retirementRequested = false;
    const stop = new AbortController();

    function stopListeningWhenDone(): void {
        if (ended && held.length === 0) {
            nodePort.removeEventListener('message', onMessage);
            portClosed.removeEventListener('abort', onPortClosed);
        }
    }
    function onPortClosed(): void {
        fail(levainPortCloseReason(portClosed));
        passedAllChunks();
    }
    function fail(error: Error): void {
        failure ??= error;
        stop.abort(failure);
        if (queued && withdrawFromChunkBudget(queued)) {
            queued.resolve(false);
        }
    }
    function passedAllChunks(): void {
        while (held.length > 0) {
            held.pop();
            giveBackChunkCredit();
        }
        stopListeningWhenDone();
    }
    function throwIfStopped(): void {
        if (failure) {
            throw failure;
        }
        signal?.throwIfAborted();
    }
    function onMessage(event: MessageEvent<unknown>): void {
        const message = event.data;
        if (!isRecord(message)) {
            return;
        }
        if (isProcessorEnd(message)) {
            fail(processorEndedError(message));
            passedAllChunks();
            return;
        }
        if (message.loadToken !== loadToken) {
            return;
        }
        if (
            message.type === 'sampleChunkWritten' ||
            message.type === 'zoneTableChunkWritten' ||
            message.type === 'zoneDescriptorChunkWritten'
        ) {
            const index = held.findIndex((reservation) => {
                if (message.type === 'sampleChunkWritten') {
                    return reservation.kind === 'sample' && reservation.sampleId === message.sampleId;
                }
                if (message.type === 'zoneDescriptorChunkWritten') {
                    return reservation.kind === 'descriptor' && reservation.start === message.start;
                }
                return reservation.kind === 'zone';
            });
            if (index !== -1) {
                const reservation = held.splice(index, 1)[0];
                if (!ended && !failure && !signal?.aborted) {
                    if (reservation?.kind === 'sample') {
                        onSampleActivity();
                    } else if (reservation?.kind === 'descriptor') {
                        onDescriptorActivity();
                    } else if (reservation?.kind === 'zone') {
                        onZoneActivity();
                    }
                }
                giveBackChunkCredit();
            }
            stopListeningWhenDone();
            return;
        }
        if (message.type === 'sampleBankError') {
            fail(sampleBankFailure(message));
            return;
        }
        if (message.type === 'retiredBankReleased' && retirementRequested) {
            passedAllChunks();
        }
    }
    function sender(reservation: ChunkReservation): (send: () => void) => void {
        return (send) => {
            try {
                throwIfStopped();
                send();
            } catch (error) {
                const index = held.indexOf(reservation);
                if (index !== -1) {
                    held.splice(index, 1);
                    giveBackChunkCredit();
                    stopListeningWhenDone();
                }
                throw error;
            }
        };
    }
    async function reserve(reservation: ChunkReservation): Promise<(send: () => void) => void> {
        throwIfStopped();
        if (chunkBudget.credits > 0 && chunkBudget.waiters.length === 0) {
            chunkBudget.credits -= 1;
            held.push(reservation);
            return sender(reservation);
        }
        const answered = Promise.withResolvers<boolean>();
        const waiter: BudgetWaiter = { resolve: answered.resolve, granted: false };
        queued = waiter;
        chunkBudget.waiters.push(waiter);
        try {
            const granted = await raceAbortSignal(answered.promise, signal);
            if (!granted) {
                throw failure ?? new Error('Levain sample upload stopped waiting for a chunk credit');
            }
            throwIfStopped();
        } catch (error) {
            // A load can end after a credit was handed over but before this
            // continuation used it. Pass that unused credit on exactly once.
            // A waiter a failure removed was handed none, so it has nothing to pass on.
            if (!withdrawFromChunkBudget(waiter) && waiter.granted) {
                giveBackChunkCredit();
            }
            throw error;
        } finally {
            queued = null;
        }
        held.push(reservation);
        return sender(reservation);
    }

    nodePort.addEventListener('message', onMessage);
    portClosed.addEventListener('abort', onPortClosed, { once: true });
    if (portClosed.aborted) {
        onPortClosed();
    }
    return {
        reserve,
        hasOutstandingZoneChunks: () =>
            held.some((reservation) => reservation.kind === 'zone' || reservation.kind === 'descriptor'),
        stopped: stop.signal,
        allowRetirement: () => {
            retirementRequested = true;
        },
        dispose: () => {
            ended = true;
            fail(new Error('Levain sample upload ended'));
            stopListeningWhenDone();
        },
    };
}

/**
 * Post one decoded sample as `beginSample`, its PCM in `sampleChunk` messages
 * of at most `LEVAIN_SAMPLE_CHUNK_FLOATS` floats, then `sealSample`, in that
 * order on one port. The worklet reserves the sample's storage once at begin
 * and copies one chunk per message, so no message holds the render thread for a
 * whole sample's copy.
 *
 * Each chunk is a copy of its slice, transferred: posting a view of the bank's
 * shared buffer would clone the whole underlying buffer, and the decoded bank
 * stays cached for later loads, so its own buffer cannot be handed away.
 *
 * Each chunk waits for a slot from `pacer`, so the worklet never holds more
 * than `LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT` queued chunks and cannot drain a long
 * run of them between two render quanta.
 */
async function uploadSampleInChunks(
    nodePort: MessagePort,
    loadToken: number,
    sampleId: number,
    decoded: { data: Float32Array; frameCount: number; channels: number; sampleRate: number },
    pacer: ChunkPacer
): Promise<void> {
    nodePort.postMessage({
        type: 'beginSample',
        loadToken,
        sampleId,
        frameCount: decoded.frameCount,
        channels: decoded.channels,
        sampleRate: decoded.sampleRate,
    });
    for (let offset = 0; offset < decoded.data.length; offset += LEVAIN_SAMPLE_CHUNK_FLOATS) {
        const post = await pacer.reserve({ kind: 'sample', sampleId });
        post(() => {
            const data = decoded.data.slice(offset, offset + LEVAIN_SAMPLE_CHUNK_FLOATS);
            nodePort.postMessage({ type: 'sampleChunk', loadToken, sampleId, data }, [data.buffer]);
        });
    }
    nodePort.postMessage({ type: 'sealSample', loadToken, sampleId });
}

function createZoneTableRequest(
    zones: readonly LevainZoneSpan[],
    dimensions: { numArticulations: number; numMics: number },
    velocityFallback: boolean | undefined
): Parameters<LevainZoneTableBuilder>[0] {
    const request: Parameters<LevainZoneTableBuilder>[0] = { zones, ...dimensions };
    if (velocityFallback) {
        request.velocityFallback = true;
    }
    return request;
}

/**
 * Post a bank's zone tables as `reserveZoneTables`, then the LUT and the arena
 * in `zoneTableChunk` messages of at most `LEVAIN_ZONE_TABLE_CHUNK_ENTRIES`
 * entries, then `sealZoneTables`, in that order on one port. The worklet
 * reserves the tables once and appends one checked chunk per message, so no
 * message builds or copies whole tables on the render thread. Each chunk is a
 * transferred copy of its slice and waits for a credit from `pacer`, the
 * budget the sample chunks share.
 */
async function uploadZoneTables(
    nodePort: MessagePort,
    loadToken: number,
    dimensions: { numArticulations: number; numMics: number },
    tables: LevainZoneTables,
    pacer: ChunkPacer
): Promise<void> {
    if (tables.lut.length % 2 !== 0) {
        throw new Error('Levain zone-table builder returned a LUT that is not (offset, count) pairs');
    }
    nodePort.postMessage({
        type: 'reserveZoneTables',
        loadToken,
        numArticulations: dimensions.numArticulations,
        numMics: dimensions.numMics,
        lutEntries: tables.lut.length / 2,
        arenaEntries: tables.arena.length,
    });
    await uploadZoneTableInChunks(nodePort, loadToken, 'lut', tables.lut, 2, pacer);
    await uploadZoneTableInChunks(nodePort, loadToken, 'arena', tables.arena, 1, pacer);
    nodePort.postMessage({ type: 'sealZoneTables', loadToken });
}

async function uploadZoneTableInChunks(
    nodePort: MessagePort,
    loadToken: number,
    table: 'lut' | 'arena',
    words: Uint32Array,
    wordsPerEntry: number,
    pacer: ChunkPacer
): Promise<void> {
    const chunkWords = LEVAIN_ZONE_TABLE_CHUNK_ENTRIES * wordsPerEntry;
    for (let offset = 0; offset < words.length; offset += chunkWords) {
        const post = await pacer.reserve({ kind: 'zone' });
        post(() => {
            const data = words.slice(offset, offset + chunkWords);
            nodePort.postMessage({ type: 'zoneTableChunk', loadToken, table, start: offset / wordsPerEntry, data }, [
                data.buffer,
            ]);
        });
    }
}

type UploadZoneDescriptorsInput = {
    bank: DecodedBank;
    sampleIdMap: ReadonlyMap<string, number>;
    nodePort: MessagePort;
    loadToken: number;
    pacer: ChunkPacer;
    signal?: AbortSignal;
};

async function uploadZoneDescriptors({
    bank,
    sampleIdMap,
    nodePort,
    loadToken,
    pacer,
    signal,
}: UploadZoneDescriptorsInput): Promise<LevainZoneSpan[]> {
    const zoneSpans: LevainZoneSpan[] = [];
    let zoneId = 0;
    let descriptors: LevainZoneDescriptor[] = [];
    for (const bankZone of bank.zones) {
        signal?.throwIfAborted();
        const { zone, articulationId } = bankZone;
        descriptors.push(describeZoneDescriptor({ bank, sampleIdMap, bankZone, zoneId }));
        const span: LevainZoneSpan = {
            zoneId,
            articulationId,
            micId: zone.micId,
            loKey: zone.loKey,
            hiKey: zone.hiKey,
            loVel: zone.loVel,
            hiVel: zone.hiVel,
        };
        if (zone.isRelease) {
            span.isRelease = true;
        }
        zoneSpans.push(span);
        zoneId++;
        if (descriptors.length === LEVAIN_ZONE_DESCRIPTOR_CHUNK_SIZE) {
            const start = zoneId - descriptors.length;
            const post = await pacer.reserve({ kind: 'descriptor', start });
            post(() => {
                nodePort.postMessage({ type: 'zoneDescriptorChunk', loadToken, start, descriptors });
            });
            descriptors = [];
        }
    }
    if (descriptors.length > 0) {
        const start = zoneId - descriptors.length;
        const post = await pacer.reserve({ kind: 'descriptor', start });
        post(() => {
            nodePort.postMessage({ type: 'zoneDescriptorChunk', loadToken, start, descriptors });
        });
    }
    return zoneSpans;
}

export type LoadInstrumentFromManifestInput = {
    manifestUrl: string;
    basePath: string;
    expectedInstrumentId: string;
    nodePort: MessagePort;
    /** Computes the bank's zone tables off the render thread; never builds them on the render thread. */
    buildZoneTables: LevainZoneTableBuilder;
    velocityFallback?: boolean;
    lod?: SampleLodConfig;
    onProgress?: (progress: number | { type: 'activity' }) => void;
    signal?: AbortSignal;
};

// ---------------------------------------------------------------------------
// Manifest loader
// ---------------------------------------------------------------------------

/**
 * Load a complete instrument from a manifest file.
 * Negotiates shared-bank ownership, uploads PCM only for the elected owner,
 * stages the zone tables `buildZoneTables` computed (every role stages its own),
 * and resolves only after the worklet commits the bank.
 *
 * @param manifestUrl URL to the JSON manifest
 * @param basePath Base path for sample file URLs
 * @param nodePort The worklet node's MessagePort
 * @param lod LOD configuration for memory management
 * @param onProgress Optional progress callback (0-1)
 * @param signal Optional abort signal. When a newer load supersedes this one,
 *   the caller aborts it; per-load tokens fence any messages already queued for
 *   the superseded transaction from the replacement bank.
 * @returns The decoded bank the worklet committed, or undefined when the
 *   caller's own pre-flight checks abort this load before it ever asks the
 *   worklet to negotiate a bank (a superseded load resolves rather than
 *   throwing; see the `signal` fencing above). Once `commitSampleBank` has been
 *   posted, an abort no longer settles this promise locally — the worklet may
 *   already be delivering its commit — so only the worklet's own terminal
 *   answer settles it from there: `sampleBankLoaded` resolves with the bank
 *   (even though aborted), and `sampleBankError`, `error`, or `disposed`
 *   rejects with the abort's reason or the worklet's own failure.
 */
export async function loadInstrumentFromManifest({
    manifestUrl,
    basePath,
    expectedInstrumentId,
    nodePort,
    buildZoneTables,
    velocityFallback,
    lod = DEFAULT_LOD,
    onProgress,
    signal,
}: LoadInstrumentFromManifestInput): Promise<DecodedBank | undefined> {
    const portClosed = getLevainPortCloseSignal(nodePort);
    portClosed.throwIfAborted();
    let lease: DecodedBankLease;
    try {
        lease = await decodedBankResource.acquire({
            manifestUrl,
            basePath,
            expectedInstrumentId,
            lod,
            onProgress,
            signal,
        });
    } catch (error) {
        if (signal?.aborted) {
            return undefined;
        }
        throw error;
    }
    if (signal?.aborted) {
        lease.release();
        return undefined;
    }

    if (portClosed.aborted) {
        lease.release();
        portClosed.throwIfAborted();
    }
    const bank = lease.bank;
    // Register with the port before anything is posted, so a load that starts
    // while this one may still commit waits for it (see `PortLoads`).
    const loads = portLoadsOf(nodePort);
    const previous = loads.tail;
    const over = Promise.withResolvers<void>();
    loads.tail = over.promise;
    // Set once `beginSampleBank` is posted: from then on the worklet holds a
    // bank for this token that someone must free, whether the load commits or not.
    let postedLoadToken: number | null = null;
    let releaseStarted = false;
    let handshake: SampleBankHandshake | null = null;
    let completed = false;
    // Paces the chunk uploads of this load; made with its handshake.
    let chunkPacer: ChunkPacer | null = null;
    let shipment: SharedShipment | undefined;
    let registeredLoadToken: number | undefined;
    let ownerLoadToken: number | undefined;
    let uploadsPcm = false;
    let commitPosted = false;
    // Fully staged followers still wait for their owner's bank publication.
    // Each follower's own builder and zone upload keep independent deadlines.
    function joinOwnerShipment(): void {
        if (
            !commitPosted ||
            ownerLoadToken === undefined ||
            chunkPacer?.hasOutstandingZoneChunks() ||
            signal?.aborted
        ) {
            return;
        }
        const owner = sharedShipments.get(ownerLoadToken);
        if (owner?.bankKey === bank.bankKey) {
            lease.setSharedShipmentGroup(owner.group);
        }
    }
    try {
        // Hold this load's `beginSampleBank` until every earlier load on the
        // port is over, the bank the last one displaced fully freed a bounded
        // step at a time; begin would otherwise free what is left in one call
        // on the render thread. An abort ends the wait (the promise itself
        // never rejects).
        await raceAbortSignal(previous, signal).catch(() => undefined);
        if (signal?.aborted) {
            return undefined;
        }
        portClosed.throwIfAborted();
        if (loads.processorEnded) {
            // The processor gives no bank answer from here on, so a begin
            // would never be answered.
            throw loads.processorEnded;
        }
        const loadToken = allocateBankLoadToken();
        handshake = createSampleBankHandshake(nodePort, loadToken, signal);
        // Made before the begin whatever the role: a load that uploads no PCM
        // still stages its zone tables, and must hear the processor end or
        // the worklet refuse the load while they are being built.
        shipment = { bankKey: bank.bankKey, group: Symbol('Levain PCM shipment') };
        sharedShipments.set(loadToken, shipment);
        registeredLoadToken = loadToken;
        const pacer = createChunkPacer(
            nodePort,
            loadToken,
            signal,
            lease.reportSharedShipmentActivity,
            () => {
                lease.reportActivity();
                joinOwnerShipment();
            },
            () => {
                if (uploadsPcm && sharedShipments.get(loadToken) === shipment) {
                    lease.reportSharedShipmentActivity();
                } else {
                    lease.reportActivity();
                }
                joinOwnerShipment();
            }
        );
        chunkPacer = pacer;
        nodePort.postMessage({
            type: 'beginSampleBank',
            bankKey: bank.bankKey,
            instrumentId: bank.instrumentId,
            loadToken,
        });
        postedLoadToken = loadToken;

        const decision = await handshake.uploadRequired;
        const { uploadRequired } = decision;
        ownerLoadToken = decision.ownerLoadToken;
        signal?.throwIfAborted();
        if (uploadRequired) {
            uploadsPcm = true;
            lease.setSharedShipmentGroup(shipment.group);
        }
        lease.reportActivity();
        const sampleIdMap = new Map<string, number>();
        for (const [sampleId, file] of bank.files.entries()) {
            signal?.throwIfAborted();
            const decoded = bank.samples.get(file);
            if (!decoded) {
                throw new Error(`Decoded Levain bank ${bank.instrumentId}@${bank.version} is missing ${file}`);
            }
            sampleIdMap.set(file, sampleId);
            if (uploadRequired) {
                await uploadSampleInChunks(nodePort, loadToken, sampleId, decoded, pacer);
            }
        }

        const zoneSpans = await uploadZoneDescriptors({ bank, sampleIdMap, nodePort, loadToken, pacer, signal });

        // Recorded interval samples. The engine prefers one of these over its
        // crossfade fallback for any slur whose (interval, dynamic, transition
        // type) it can match.
        //
        // Grouped with the other staging messages for readability, not because
        // the position matters: `LevainEngine::add_legato_transition` adds to
        // the pending bank's transition store the same way `add_zone` adds to
        // its zone map, and `commit_sample_bank` swaps that store in, so a
        // message landing either side of the zone tables still takes.
        // `loadToken` is what makes a transition from an abandoned load stale.
        for (const transition of bank.legatoTransitions) {
            signal?.throwIfAborted();
            const sampleId = sampleIdMap.get(transition.file);
            if (sampleId === undefined) {
                throw new Error(
                    `Decoded Levain bank ${bank.instrumentId}@${bank.version} has no id for ${transition.file}`
                );
            }
            nodePort.postMessage({
                type: 'addLegatoTransition',
                loadToken,
                sampleId,
                interval: transition.interval,
                transitionType: transition.transitionType,
                dynamic: transition.dynamic,
                crossfadeOutMs: transition.crossfadeOutMs,
            });
        }

        const dimensions = { numArticulations: bank.numArticulations, numMics: bank.numMics };
        // The build stops at once on an abort, on this load's refusal or on the
        // processor ending, and nothing is staged once any of them has come.
        const building = signal ? AbortSignal.any([signal, pacer.stopped]) : pacer.stopped;
        const request = createZoneTableRequest(zoneSpans, dimensions, velocityFallback);
        const tables = await raceAbortSignal(buildZoneTables(request, building), building);
        building.throwIfAborted();
        await uploadZoneTables(nodePort, loadToken, dimensions, tables, pacer);

        nodePort.postMessage({ type: 'commitSampleBank', loadToken });
        // From here the worklet may commit before it ever sees a later abort
        // (see `onAbort`'s use of this flag) — tell the handshake so a
        // superseding abort waits for the worklet's own terminal message
        // instead of rejecting a load the engine goes on to commit.
        handshake.markCommitPosted();
        commitPosted = true;
        joinOwnerShipment();
        await handshake.completed;
        lease.reportActivity();
        completed = true;
        releaseStarted = true;
        pacer.allowRetirement();
        releaseRetiredBank(nodePort, loads, loadToken, { onOver: over.resolve });
        return bank;
    } finally {
        lease.setSharedShipmentGroup(undefined);
        if (registeredLoadToken !== undefined && sharedShipments.get(registeredLoadToken) === shipment) {
            sharedShipments.delete(registeredLoadToken);
        }
        // A failed abort post leaves the bank fenced until the processor ends.
        const canRequestRetirement = handshake && !completed ? handshake.cancel() : true;
        if (canRequestRetirement) {
            chunkPacer?.allowRetirement();
        }
        chunkPacer?.dispose();
        if (!releaseStarted) {
            if (postedLoadToken === null) {
                // It never posted a begin: it is over once the loads before it are.
                over.resolve(previous);
            } else {
                // The worklet retired the bank this load staged when it aborted
                // it, or committed it before the abort arrived. Either way the
                // load is over only once that bank is freed, and the port
                // delivers this request after the abort.
                releaseRetiredBank(nodePort, loads, postedLoadToken, {
                    onOver: over.resolve,
                    canRequest: canRequestRetirement,
                });
            }
        }
        lease.release();
    }
}
