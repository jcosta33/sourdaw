import { logger } from '#/infra/logger/appLogger';

import {
    advanceRuntimeDiscontinuityEpoch,
    releaseYeastRuntimePreview,
    resetYeastRuntimePreview,
    retirePreviewBindings,
} from './yeastRuntimeContinuity';
import {
    deliverYeastRuntimeBlock,
    enqueueRuntimeOperation,
    ensureRuntimeNode,
    failCurrentRuntime,
    invalidateCurrentRuntime,
    prepareRawWorker,
    prepareRuntimeContext,
    processRuntimeBlockOnNode,
    retireOrdinaryStartup,
    retirePreparedWorker,
    retireStalePreparedNode,
    trySendAllNotesOff,
    usesExtendedStartup,
} from './yeastRuntimeNodeLifecycle';
import {
    collectActiveOutputNotes,
    emitNotesOff,
    reconcileStaleReleases,
    recordAcceptedOutputNotes,
    setYeastRuntimeNotesOffHandler,
    setYeastRuntimeOutputPanicHandler,
    settleRuntimeOutputNotes,
} from './yeastRuntimeOutputNotes';
import {
    clearAppliedProjection,
    markProjectionApplied,
    recordProjection,
    workerHoldsProcessorsOf,
    type ProjectionRecord,
} from './yeastRuntimeProjection';
import {
    isLiveRuntime,
    yeastRuntimeSession as session,
    type BrowserPlayStartup,
    type ProcessYeastRuntimeBlockInput,
    type ProcessYeastRuntimeTransactionInput,
} from './yeastRuntimeSession';
import { migrateRetainedYeastRuntimeSession } from './yeastRuntimeSessionMigration';
import {
    classifyQueuedYeastAdmission,
    redeemPreparedYeastWorker,
    runYeastTransactionAttempts,
    type QueuedTransaction,
    type YeastTransactionAttemptResult,
    type YeastTransactionState,
} from './yeastRuntimeTransactions';

import type { MidiEvent } from '../models/MidiEvent';
import type { YeastProcessorCommand } from '../models/YeastProcessorCommand';
import type { YeastProcessorProjectionItem, YeastRuntimeStatus } from '../models/YeastProcessorProjection';
import type { YeastWorkerResult } from './YeastWorkerClient';

type YeastRuntimeCommandResult =
    { delivered: true } | { delivered: false; reason: 'runtime-unavailable' | 'delivery-failed' };

type RuntimeProjectionAttempt = {
    record: ProjectionRecord;
    initialNode: YeastWorkerResult | null;
    initialGeneration: number;
    initialization: Promise<YeastWorkerResult | null> | null;
};

migrateRetainedYeastRuntimeSession();

function commitAppliedYeastProjection(
    node: YeastWorkerResult,
    record: ProjectionRecord,
    generation: number,
    topologyChanged: boolean
): void {
    if (!isLiveRuntime(node, generation)) {
        throw new Error('Yeast Worker projection generation changed');
    }
    markProjectionApplied(session, record);
    if (topologyChanged) {
        emitNotesOff(session, collectActiveOutputNotes(session, generation));
    }
}

async function pushProjectionToNode(
    node: YeastWorkerResult,
    generation: number,
    record: ProjectionRecord,
    topologyChanged: boolean
): Promise<void> {
    try {
        await node.setProjection(record.projection);
    } catch (error: unknown) {
        if (isLiveRuntime(node, generation)) {
            failCurrentRuntime(node, error);
        }
        throw error;
    }
    commitAppliedYeastProjection(node, record, generation, topologyChanged);
}

async function applyRuntimeProjectionRecord(attempt: RuntimeProjectionAttempt): Promise<void> {
    if (session.generation !== attempt.initialGeneration) {
        throw new Error('Yeast Worker projection generation changed');
    }

    let node = attempt.initialNode;
    if (attempt.initialization) {
        await attempt.initialization;
        if (session.generation !== attempt.initialGeneration) {
            throw new Error('Yeast Worker projection generation changed');
        }
        node = attempt.initialNode ?? session.node;
    }
    if (!node || !isLiveRuntime(node, attempt.initialGeneration)) {
        return;
    }

    if (session.appliedProjectionRevision === attempt.record.revision) {
        return;
    }
    const topologyChanged = !workerHoldsProcessorsOf(session, attempt.record.projection);
    await pushProjectionToNode(node, attempt.initialGeneration, attempt.record, topologyChanged);
}

export async function applyYeastRuntimeProjection(projection: readonly YeastProcessorProjectionItem[]): Promise<void> {
    const record = recordProjection(session, projection);
    const initialNode = session.node;
    const initialGeneration = session.generation;
    const initialization = session.nodePromise;
    await enqueueRuntimeOperation(() =>
        applyRuntimeProjectionRecord({ record, initialNode, initialGeneration, initialization })
    );
}

/**
 * Preserve the existing fire-and-forget caller contract while ensuring a
 * dynamic projection failure still invalidates the runtime and publishes its
 * error through the runtime status path.
 */
export function setYeastRuntimeProjection(projection: readonly YeastProcessorProjectionItem[]): void {
    void applyYeastRuntimeProjection(projection).catch((error: unknown) => {
        logger.warn('[Yeast] Dynamic projection update failed:', error);
    });
}

/**
 * Commands are delivered only to the ready node; they are never retained for
 * projection replay or retried after an uncertain delivery.
 */
export async function sendYeastRuntimeCommand(command: YeastProcessorCommand): Promise<YeastRuntimeCommandResult> {
    const node = session.node;
    if (!node || session.status !== 'ready' || session.nodePromise) {
        return { delivered: false, reason: 'runtime-unavailable' };
    }
    const generation = session.generation;

    try {
        const ack = await enqueueRuntimeOperation(async () => {
            if (!isLiveRuntime(node, generation)) {
                throw new Error('Yeast Worker runtime generation changed');
            }
            return node.sendCommand(command);
        });
        if (!isLiveRuntime(node, generation) || !ack.accepted) {
            return { delivered: false, reason: 'delivery-failed' };
        }
        return { delivered: true };
    } catch (error: unknown) {
        if (session.node === node && session.generation === generation) {
            failCurrentRuntime(node, error);
        }
        return { delivered: false, reason: 'delivery-failed' };
    }
}

export async function ensureYeastRuntime(input: {
    context: BaseAudioContext;
    projection: readonly YeastProcessorProjectionItem[];
}): Promise<YeastWorkerResult | null> {
    recordProjection(session, input.projection);
    return ensureRuntimeNode(input);
}

export async function processYeastRuntimeBlock(input: ProcessYeastRuntimeBlockInput): Promise<MidiEvent[] | null> {
    const node = session.node;
    if (!node || session.status !== 'ready' || session.nodePromise || node.context !== input.context) {
        return null;
    }

    const generation = session.generation;
    try {
        return await enqueueRuntimeOperation(() => {
            if (!isLiveRuntime(node, generation)) {
                throw new Error('Yeast Worker runtime changed during MIDI processing');
            }
            return deliverYeastRuntimeBlock(node, generation, input);
        });
    } catch (error: unknown) {
        if (isLiveRuntime(node, generation)) {
            failCurrentRuntime(node, error);
        }
        throw error;
    }
}

function handleAdmittedYeastFailure(
    state: QueuedTransaction,
    node: YeastWorkerResult,
    generation: number,
    error: unknown
): null {
    if (isLiveRuntime(node, generation)) {
        if (state.ticket && !state.ticket.isCurrent()) {
            invalidateCurrentRuntime(node);
            session.status = 'uninitialized';
            session.error = undefined;
            return null;
        }
        failCurrentRuntime(node, error);
    }
    throw error;
}

async function processAdmittedYeastTransaction(
    state: QueuedTransaction,
    node: YeastWorkerResult,
    record: ProjectionRecord
): Promise<MidiEvent[] | null> {
    const { input, ticket, preparedRaw } = state;
    const generation = session.generation;
    if (!isLiveRuntime(node, generation)) {
        throw new Error('Yeast Worker runtime changed during MIDI processing');
    }

    try {
        if (session.appliedProjectionRevision !== record.revision) {
            const topologyChanged = !workerHoldsProcessorsOf(session, record.projection);
            await node.setProjection(record.projection);
            commitAppliedYeastProjection(node, record, generation, topologyChanged);
        }

        if (ticket && !ticket.isCurrent()) {
            retireStalePreparedNode(node, preparedRaw, generation);
            return null;
        }
        const processedEvents = await processRuntimeBlockOnNode(node, generation, input);
        if (ticket && !ticket.isCurrent()) {
            reconcileStaleReleases(session, processedEvents, generation, {
                prepared: preparedRaw !== undefined,
                fallbackTrackId: input.trackId,
            });
            retireStalePreparedNode(node, preparedRaw, generation);
            return null;
        }
        if (!ticket) {
            recordAcceptedOutputNotes(session, processedEvents, generation, input.trackId);
        }
        return processedEvents;
    } catch (error: unknown) {
        return handleAdmittedYeastFailure(state, node, generation, error);
    }
}

async function processQueuedYeastTransaction(state: QueuedTransaction): Promise<YeastTransactionAttemptResult> {
    const { input, ticket, preparedRaw, transactionGeneration, callTimeRecord } = state;
    const admission = classifyQueuedYeastAdmission(session, state, retirePreparedWorker);
    if (admission !== 'admitted') {
        return { events: null, generationExpired: admission === 'generation-expired' };
    }
    const record = callTimeRecord ?? recordProjection(session, input.projection);
    if (!redeemPreparedYeastWorker(session, preparedRaw, retirePreparedWorker)) {
        return { events: null, generationExpired: false };
    }
    let preparedIsCurrent: (() => boolean) | undefined;
    if (preparedRaw) {
        preparedIsCurrent = ticket?.isCurrent;
    }
    const node = await ensureRuntimeNode(
        { context: input.context, projection: record.projection },
        record,
        preparedRaw,
        preparedIsCurrent
    );
    if (!node || node.context !== input.context || (ticket && !ticket.isCurrent())) {
        if (node) {
            retireStalePreparedNode(node, preparedRaw, transactionGeneration);
        }
        return { events: null, generationExpired: false };
    }

    const events = await processAdmittedYeastTransaction(state, node, record);
    return { events, generationExpired: false };
}

async function admitColdYeastTransaction(state: {
    ticket: BrowserPlayStartup;
    input: ProcessYeastRuntimeTransactionInput;
    transactionGeneration: number;
}): Promise<{ admitted: boolean; preparedRaw?: YeastWorkerResult }> {
    const { ticket, input, transactionGeneration } = state;
    if (!ticket.isCurrent()) {
        return { admitted: false };
    }
    if (session.nodePromise) {
        // Joining an in-flight startup cannot install this ticket's extended
        // timeout, so the shared cold-start claim belongs only to starting one.
        const joined = await session.nodePromise;
        if (!joined || !ticket.isCurrent() || !isLiveRuntime(joined, transactionGeneration)) {
            return { admitted: false };
        }
        return { admitted: true };
    }
    if (usesExtendedStartup(ticket, input.projection) && !ticket.claimColdStart()) {
        return { admitted: false };
    }
    const raw = await prepareRawWorker(input.context, transactionGeneration, ticket, input.projection);
    if (!raw) {
        return { admitted: false };
    }
    return { admitted: true, preparedRaw: raw };
}

/**
 * A cold start can wait while newer projections are recorded. Those updates
 * must win when the prepared worker is adopted; otherwise adopting this
 * transaction's older input would overwrite them. A wait with no newer
 * projection still records this transaction's input at the admitted point.
 */
function recordColdAdmittedProjection(
    projection: readonly YeastProcessorProjectionItem[],
    revisionBeforeAdmission: number
): ProjectionRecord {
    if (session.projectionRevision !== revisionBeforeAdmission) {
        return { projection: session.projection, revision: session.projectionRevision };
    }
    return recordProjection(session, projection);
}

async function runYeastTransactionAttempt(
    state: YeastTransactionState,
    transactionGeneration: number
): Promise<YeastTransactionAttemptResult> {
    let preparedRaw: YeastWorkerResult | undefined;
    let admissionProjectionRevision: number | null = null;
    if (state.ticket && !state.onlyWhileWorkerHolds && !session.node) {
        admissionProjectionRevision = session.projectionRevision;
        const admission = await admitColdYeastTransaction({
            ticket: state.ticket,
            input: state.input,
            transactionGeneration,
        });
        if (!admission.admitted) {
            return { events: null, generationExpired: false };
        }
        preparedRaw = admission.preparedRaw;
    }
    let callTimeRecord: ProjectionRecord | null = null;
    if (!state.onlyWhileWorkerHolds && !state.ticket) {
        callTimeRecord = recordProjection(session, state.input.projection);
    } else if (admissionProjectionRevision !== null) {
        callTimeRecord = recordColdAdmittedProjection(state.input.projection, admissionProjectionRevision);
    }
    return enqueueRuntimeOperation(() =>
        processQueuedYeastTransaction({
            input: state.input,
            ticket: state.ticket,
            preparedRaw,
            transactionGeneration,
            onlyWhileWorkerHolds: state.onlyWhileWorkerHolds,
            callTimeRecord,
            rackId: state.rackId,
            routeId: state.routeId,
        })
    );
}

export async function processYeastRuntimeTransaction(
    input: ProcessYeastRuntimeTransactionInput
): Promise<MidiEvent[] | null> {
    // A guarded delivery is judged where earlier queued installs have landed,
    // and records its projection only once it passes.
    const onlyWhileWorkerHolds = input.onlyWhileProjectionCurrent === true;
    const rackId = input.rackId ?? input.trackId;
    const routeId = input.routeId ?? input.trackId;
    const ticket = input.browserPlayStartup;
    if (ticket && !ticket.isCurrent()) {
        return null;
    }
    prepareRuntimeContext(input.context);
    const transactionGeneration = session.generation;
    if (session.preparedWorker && !session.preparedWorker.owner.isCurrent()) {
        retirePreparedWorker();
    }
    if (session.preparedWorker && session.preparedWorker.owner !== ticket) {
        return null;
    }
    const skippedColdAdmission = ticket !== undefined && !onlyWhileWorkerHolds && session.node !== null;
    const transactionState: YeastTransactionState = { input, ticket, onlyWhileWorkerHolds, rackId, routeId };
    return runYeastTransactionAttempts(
        session,
        { state: transactionState, transactionGeneration, skippedColdAdmission },
        (generation) => runYeastTransactionAttempt(transactionState, generation)
    );
}

function retirePreparedWorkerWithoutStartup(): boolean {
    if (!session.preparedWorker) {
        return false;
    }
    retirePreparedWorker();
    return !session.nodePromise && !session.startupController;
}

export async function sendYeastRuntimeAllNotesOff(nowSamples: number): Promise<void> {
    retirePreviewBindings();
    const node = session.node;
    if (!node && retirePreparedWorkerWithoutStartup()) {
        return;
    }
    if (!node || session.status !== 'ready' || session.nodePromise) {
        if (session.context === null) {
            // There is no context to scope this panic to yet, so do not retain it.
            return;
        }
        // Panic is idempotent; keep only the latest request during initialization.
        session.pendingAllNotesOff = {
            context: session.context,
            generation: session.generation,
            nowSamples,
        };
        return;
    }

    const generation = session.generation;
    try {
        await enqueueRuntimeOperation(async () => {
            if (!isLiveRuntime(node, generation)) {
                throw new Error('Yeast Worker runtime generation changed');
            }
            await trySendAllNotesOff(node, nowSamples, generation);
        });
    } catch (error: unknown) {
        if (isLiveRuntime(node, generation)) {
            failCurrentRuntime(node, error);
        }
    }
}

const acceptedPreparedOutputStartups = new WeakSet<object>();

/**
 * Records the processed outputs of a browser-play preparation once the
 * scheduler has emitted them. The startup witness must still be the current
 * preparation, and one witness is accepted at most once.
 */
export function acceptPreparedYeastRuntimeOutputNotes(
    events: readonly MidiEvent[],
    fallbackTrackId: string,
    startup: { isCurrent: () => boolean }
): void {
    if (!startup.isCurrent() || acceptedPreparedOutputStartups.has(startup)) {
        return;
    }
    acceptedPreparedOutputStartups.add(startup);
    recordAcceptedOutputNotes(session, events, session.generation, fallbackTrackId);
}

export function destroyYeastRuntime(): void {
    retirePreparedWorker();
    retireOrdinaryStartup();
    if (
        session.context === null &&
        session.node === null &&
        session.nodePromise === null &&
        session.activeOutputNotes.size === 0
    ) {
        retirePreviewBindings(null);
        return;
    }

    const node = session.node;
    if (node) {
        invalidateCurrentRuntime(node);
    } else {
        settleRuntimeOutputNotes(session, session.generation);
        retirePreviewBindings(null);
        advanceRuntimeDiscontinuityEpoch();
        session.generation += 1;
        session.nodePromise = null;
        session.processTail = Promise.resolve();
        clearAppliedProjection(session);
        session.pendingAllNotesOff = null;
    }
    session.context = null;
    session.status = 'uninitialized';
    session.error = undefined;
}

export function getYeastRuntimeStatus(): YeastRuntimeStatus {
    return session.status;
}

export function getYeastRuntimeError(): string | undefined {
    return session.error;
}

export {
    releaseYeastRuntimePreview,
    resetYeastRuntimePreview,
    setYeastRuntimeNotesOffHandler,
    setYeastRuntimeOutputPanicHandler,
};
