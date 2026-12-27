import { logger } from '#/infra/logger/appLogger';
import { createHmrPersistentState } from '#/utils/HMR/createHmrPersistentState';

import { yeastPreviewTap, type YeastPreviewBinding } from './yeastPreviewTap';
import {
    emitNotesOff,
    flushPendingNotesOff,
    collectActiveOutputNotes,
    flushPendingOutputPanic,
    settleRuntimeOutputNotes,
    recordAcceptedOutputNotes,
    recordWorkerNotesOff,
    reconcileStaleReleases,
} from './yeastRuntimeOutputNotes';
import {
    createYeastRuntimeSession,
    recordProjection,
    markProjectionApplied,
    clearAppliedProjection,
    workerHoldsProcessorsOf,
    type YeastRuntimeSession,
    type ProcessYeastRuntimeBlockInput,
    type ProcessYeastRuntimeTransactionInput,
    type BrowserPlayStartup,
    type ProjectionRecord,
    type InitialYeastProjection,
} from './yeastRuntimeSession';
import { createYeastWorker, type YeastWorkerResult } from './YeastWorkerClient';

import type { YeastNotesOffPayload } from '../events/YeastNotesOffPayload';
import type { MidiEvent, TransportInfo } from '../models/MidiEvent';
import type { YeastProcessorCommand } from '../models/YeastProcessorCommand';
import type { YeastProcessorProjectionItem, YeastRuntimeStatus } from '../models/YeastProcessorProjection';

// Browser playback can spend one bounded pre-roll on a cold Worker handshake.
const BROWSER_PLAY_STARTUP_TIMEOUT_MS = 250;
const YEAST_RUNTIME_SESSION_VERSION = 10;

const session = createHmrPersistentState<YeastRuntimeSession>('yeast.runtime', () =>
    createYeastRuntimeSession(YEAST_RUNTIME_SESSION_VERSION)
);

if (!Number.isSafeInteger(session.discontinuityEpoch) || session.discontinuityEpoch < 0) {
    session.discontinuityEpoch = 0;
}
if (!(session.previewBindings instanceof Map)) {
    session.previewBindings = new Map();
}

session.preparedWorker ??= null;
session.startupController ??= null;

// Retained pre-v9 sessions either use the pitch-only host note-off contract,
// predate the preview sidecar listener, or deliver preview inline with scheduler
// replies. A same-version HMR evaluation also owns fresh listener closures, so
// revoke any retained Worker generation instead of leaving it bound to the old
// module's preview tap.
const retainedRuntimeNeedsRebind =
    session.version === YEAST_RUNTIME_SESSION_VERSION &&
    (session.node !== null || session.nodePromise !== null || session.preparedWorker !== null);
if (session.version !== YEAST_RUNTIME_SESSION_VERSION || retainedRuntimeNeedsRebind) {
    retirePreparedWorker();
    retireOrdinaryStartup();
    const staleNode = session.node;
    const retainedRuntimeMayOwnOutput = session.context !== null || session.nodePromise !== null || staleNode !== null;
    const compatible = session.version === YEAST_RUNTIME_SESSION_VERSION;
    const priorNotesOff = compatible && Array.isArray(session.pendingNotesOff) ? session.pendingNotesOff : [];
    const priorPanic = compatible && session.pendingOutputPanic === true;
    const activeNotesOff = collectActiveOutputNotes(session, session.generation);
    const pendingNotesOff = [...priorNotesOff, ...activeNotesOff];
    const hadActiveOutputNotes = activeNotesOff.length > 0;
    advanceRuntimeDiscontinuityEpoch();
    retirePreviewBindings(staleNode);
    session.version = YEAST_RUNTIME_SESSION_VERSION;
    session.generation =
        Number.isSafeInteger(session.generation) && session.generation < Number.MAX_SAFE_INTEGER
            ? session.generation + 1
            : 1;
    session.context = null;
    session.node = null;
    session.nodePromise = null;
    session.preparedWorker = null;
    session.startupController = null;
    session.processTail = Promise.resolve();
    session.projectionRevision = 0;
    clearAppliedProjection(session);
    session.status = 'uninitialized';
    session.error = undefined;
    session.onNotesOff = null;
    session.pendingNotesOff = pendingNotesOff;
    session.onOutputPanic = null;
    session.pendingOutputPanic = priorPanic || retainedRuntimeMayOwnOutput || hadActiveOutputNotes;
    session.pendingAllNotesOff = null;
    session.activeOutputNotes = new Map();
    session.activeOutputVoiceCount = 0;
    if (staleNode) {
        try {
            staleNode.destroy();
        } catch (error: unknown) {
            logger.warn('[Yeast] Stale HMR runtime destroy failed:', error);
        }
    }
}

function isLiveRuntime(node: YeastWorkerResult, generation: number): boolean {
    return session.node === node && session.generation === generation;
}

function advanceRuntimeDiscontinuityEpoch(): number {
    session.discontinuityEpoch =
        Number.isSafeInteger(session.discontinuityEpoch) && session.discontinuityEpoch < Number.MAX_SAFE_INTEGER
            ? session.discontinuityEpoch + 1
            : 1;
    return session.discontinuityEpoch;
}

function previewBindingKey(binding: Pick<YeastPreviewBinding, 'rackId' | 'routeId' | 'trackId'>): string {
    return `${binding.rackId}\u0000${binding.routeId}\u0000${binding.trackId}`;
}

function rememberPreviewBinding(binding: YeastPreviewBinding): void {
    session.previewBindings.set(previewBindingKey(binding), binding);
}

function forgetPreviewBinding(binding: YeastPreviewBinding): void {
    const key = previewBindingKey(binding);
    if (session.previewBindings.get(key)?.captureEpoch === binding.captureEpoch) {
        session.previewBindings.delete(key);
    }
}

function releasePreviewBindings(bindings: readonly YeastPreviewBinding[], node = session.node): void {
    for (const binding of bindings) {
        forgetPreviewBinding(binding);
        if (!node) {
            continue;
        }
        try {
            node.releasePreview(binding);
        } catch (error: unknown) {
            logger.warn('[Yeast] Preview binding release failed:', error);
        }
    }
}

function retirePreviewBindings(node = session.node): void {
    const bindings = new Map<string, YeastPreviewBinding>();
    for (const binding of session.previewBindings.values()) {
        bindings.set(`${previewBindingKey(binding)}\u0000${binding.captureEpoch}`, binding);
    }
    for (const binding of yeastPreviewTap.resetAll()) {
        bindings.set(`${previewBindingKey(binding)}\u0000${binding.captureEpoch}`, binding);
    }
    session.previewBindings.clear();
    releasePreviewBindings([...bindings.values()], node);
}

// Normalize before taking a preview capture: a new source epoch retires the previous bindings.
function transportForRuntime(transport: TransportInfo): TransportInfo {
    if (
        transport.discontinuityEpoch !== undefined &&
        transport.discontinuityEpoch !== session.sourceDiscontinuityEpoch
    ) {
        session.sourceDiscontinuityEpoch = transport.discontinuityEpoch;
        retirePreviewBindings();
        advanceRuntimeDiscontinuityEpoch();
    }
    return { ...transport, discontinuityEpoch: session.discontinuityEpoch };
}

export function releaseYeastRuntimePreview(binding: YeastPreviewBinding): void {
    releasePreviewBindings([binding]);
}

export function resetYeastRuntimePreview(
    scope: Readonly<{ rackId: string; routeId: string; trackId: string }>
): number | null {
    const binding = yeastPreviewTap.reset(scope);
    if (!binding) {
        return null;
    }
    releaseYeastRuntimePreview(binding);
    return yeastPreviewTap.getCaptureState(scope).captureEpoch;
}

function retireOrdinaryStartup(): void {
    const controller = session.startupController;
    session.startupController = null;
    controller?.abort();
}

function retirePreparedWorker(): void {
    const stage = session.preparedWorker;
    if (!stage) {
        return;
    }
    session.preparedWorker = null;
    stage.controller.abort();
    try {
        stage.raw?.destroy();
    } catch (error: unknown) {
        logger.warn('[Yeast] Prepared Worker destroy failed:', error);
    }
    if (
        session.generation === stage.generation &&
        session.context === stage.context &&
        session.status === 'initializing'
    ) {
        session.status = 'uninitialized';
        session.error = undefined;
    }
}

function prepareRuntimeContext(context: BaseAudioContext): void {
    if (session.context !== null && session.context !== context) {
        retirePreparedWorker();
        retireOrdinaryStartup();
        const previousNode = session.node;
        if (previousNode) {
            invalidateCurrentRuntime(previousNode);
        } else {
            settleRuntimeOutputNotes(session, session.generation);
            retirePreviewBindings(null);
            advanceRuntimeDiscontinuityEpoch();
            session.generation += 1;
            session.processTail = Promise.resolve();
            clearAppliedProjection(session);
        }
        session.pendingAllNotesOff = null;
        destroyCurrentNode();
        session.nodePromise = null;
        session.status = 'uninitialized';
        session.error = undefined;
    }

    session.context = context;
}

function enqueueRuntimeOperation<TValue>(operation: () => Promise<TValue>): Promise<TValue> {
    const next = session.processTail.then(operation, operation);
    session.processTail = next.then(
        () => undefined,
        () => undefined
    );
    return next;
}

function setRuntimeUnavailable(error: unknown): void {
    session.status = 'unavailable';
    session.error = error instanceof Error ? error.message : String(error);
}

function destroyCurrentNode(): void {
    const node = session.node;
    session.node = null;
    if (node) {
        try {
            node.destroy();
        } catch (error: unknown) {
            logger.warn('[Yeast] Worker runtime destroy failed:', error);
        }
    }
}

function invalidateCurrentRuntime(node: YeastWorkerResult): boolean {
    if (session.node !== node) {
        return false;
    }
    retirePreparedWorker();
    retireOrdinaryStartup();
    settleRuntimeOutputNotes(session, session.generation);
    retirePreviewBindings(node);
    advanceRuntimeDiscontinuityEpoch();
    session.generation += 1;
    destroyCurrentNode();
    session.nodePromise = null;
    session.processTail = Promise.resolve();
    clearAppliedProjection(session);
    session.pendingAllNotesOff = null;
    return true;
}

function retireStalePreparedNode(
    node: YeastWorkerResult,
    preparedRaw: YeastWorkerResult | undefined,
    generation: number
): void {
    if (node === preparedRaw && isLiveRuntime(node, generation)) {
        invalidateCurrentRuntime(node);
        session.status = 'uninitialized';
        session.error = undefined;
    }
}

function failCurrentRuntime(node: YeastWorkerResult, error: unknown): void {
    if (session.node !== node) {
        return;
    }
    invalidateCurrentRuntime(node);
    setRuntimeUnavailable(error);
}

async function trySendAllNotesOff(node: YeastWorkerResult, nowSamples: number, generation: number): Promise<boolean> {
    try {
        await node.allNotesOff(nowSamples);
        if (!isLiveRuntime(node, generation)) {
            return false;
        }

        emitNotesOff(session, collectActiveOutputNotes(session, generation, nowSamples));
        return true;
    } catch (error: unknown) {
        if (isLiveRuntime(node, generation)) {
            failCurrentRuntime(node, error);
        }
        return false;
    }
}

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

export async function applyYeastRuntimeProjection(projection: readonly YeastProcessorProjectionItem[]): Promise<void> {
    const record = recordProjection(session, projection);
    const initialNode = session.node;
    const initialGeneration = session.generation;
    const initialization = session.nodePromise;
    await enqueueRuntimeOperation(async () => {
        if (session.generation !== initialGeneration) {
            throw new Error('Yeast Worker projection generation changed');
        }

        let node = initialNode;
        if (initialization) {
            await initialization;
            if (session.generation !== initialGeneration) {
                throw new Error('Yeast Worker projection generation changed');
            }
            node = initialNode ?? session.node;
        }
        if (!node || !isLiveRuntime(node, initialGeneration)) {
            return;
        }

        if (session.appliedProjectionRevision === record.revision) {
            return;
        }
        const topologyChanged = !workerHoldsProcessorsOf(session, record.projection);
        try {
            await node.setProjection(record.projection);
        } catch (error: unknown) {
            if (isLiveRuntime(node, initialGeneration)) {
                failCurrentRuntime(node, error);
            }
            throw error;
        }
        commitAppliedYeastProjection(node, record, initialGeneration, topologyChanged);
    });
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

type YeastRuntimeCommandResult =
    { delivered: true } | { delivered: false; reason: 'runtime-unavailable' | 'delivery-failed' };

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

async function settleInitialYeastPanic(node: YeastWorkerResult, state: InitialYeastProjection): Promise<boolean> {
    const { context, generation, preparedRaw, initializationCurrent } = state;
    if (!isLiveRuntime(node, generation) || session.context !== context) {
        try {
            node.destroy();
        } catch (error: unknown) {
            logger.warn('[Yeast] Stale Worker runtime destroy failed:', error);
        }
        return false;
    }
    const pendingAllNotesOff = session.pendingAllNotesOff;
    session.pendingAllNotesOff = null;
    if (pendingAllNotesOff && pendingAllNotesOff.context === context && pendingAllNotesOff.generation === generation) {
        if (!(await trySendAllNotesOff(node, pendingAllNotesOff.nowSamples, generation))) {
            return false;
        }
    }
    if (!isLiveRuntime(node, generation) || session.context !== context) {
        return false;
    }
    if (initializationCurrent && !initializationCurrent()) {
        retireStalePreparedNode(node, preparedRaw, generation);
        return false;
    }
    return true;
}

async function completeInitialYeastProjection(
    node: YeastWorkerResult,
    state: InitialYeastProjection
): Promise<boolean> {
    const { context, generation, preparedRaw, initializationCurrent, initializationProjection } = state;
    try {
        const projectionToApply = initializationProjection ?? {
            projection: session.projection,
            revision: session.projectionRevision,
        };
        await node.setProjection(projectionToApply.projection);
        if (initializationCurrent && !initializationCurrent()) {
            retireStalePreparedNode(node, preparedRaw, generation);
            return false;
        }
        if (isLiveRuntime(node, generation) && session.context === context) {
            markProjectionApplied(session, projectionToApply);
        }
    } catch (error: unknown) {
        if (session.node === node && session.generation === generation) {
            if (initializationCurrent && !initializationCurrent()) {
                retireStalePreparedNode(node, preparedRaw, generation);
            } else {
                failCurrentRuntime(node, error);
            }
        }
        return false;
    }
    return settleInitialYeastPanic(node, state);
}

async function ensureYeastRuntimeInternal(
    input: {
        context: BaseAudioContext;
        projection: readonly YeastProcessorProjectionItem[];
    },
    initializationProjection?: ProjectionRecord,
    preparedRaw?: YeastWorkerResult,
    preparedIsCurrent?: () => boolean
): Promise<YeastWorkerResult | null> {
    prepareRuntimeContext(input.context);
    if (session.preparedWorker && !session.preparedWorker.owner.isCurrent()) {
        retirePreparedWorker();
    }
    if (session.preparedWorker) {
        return null;
    }
    if (session.nodePromise) {
        return session.nodePromise;
    }
    if (session.node) {
        return session.node;
    }

    const generation = session.generation;
    let initializationCurrent = preparedIsCurrent;
    session.status = 'initializing';
    session.error = undefined;

    let controller: AbortController | null = null;
    if (!preparedRaw) {
        controller = new AbortController();
    }
    if (preparedRaw) {
        session.node = preparedRaw;
    }
    if (controller) {
        session.startupController = controller;
    }
    let startup: Promise<YeastWorkerResult>;
    if (preparedRaw) {
        startup = Promise.resolve(preparedRaw);
    } else {
        startup = createYeastWorker(input.context, { signal: controller?.signal });
    }
    const nodePromise = startup
        .then(async (node) => {
            if (session.startupController === controller) {
                session.startupController = null;
            }
            if (session.generation !== generation || session.context !== input.context) {
                try {
                    node.destroy();
                } catch (error: unknown) {
                    logger.warn('[Yeast] Stale Worker runtime destroy failed:', error);
                }
                return null;
            }
            session.node = node;
            node.onTerminalError((error) => {
                if (isLiveRuntime(node, generation)) {
                    if (initializationCurrent && !initializationCurrent()) {
                        retireStalePreparedNode(node, preparedRaw, generation);
                    } else {
                        failCurrentRuntime(node, error);
                    }
                }
            });
            if (!isLiveRuntime(node, generation)) {
                return null;
            }
            node.onNotesOff((notes) => {
                if (!isLiveRuntime(node, generation)) {
                    return;
                }
                emitNotesOff(session, recordWorkerNotesOff(session, notes, generation));
            });
            node.onPreview((preview) => {
                if (!isLiveRuntime(node, generation)) {
                    return;
                }
                try {
                    yeastPreviewTap.publish(preview);
                } catch {
                    // Preview capture is observational and cannot fail runtime work.
                }
            });
            if (
                !(await completeInitialYeastProjection(node, {
                    context: input.context,
                    generation,
                    preparedRaw,
                    initializationCurrent,
                    initializationProjection,
                }))
            ) {
                return null;
            }
            if (!isLiveRuntime(node, generation) || session.context !== input.context) {
                return null;
            }
            if (initializationCurrent && !initializationCurrent()) {
                retireStalePreparedNode(node, preparedRaw, generation);
                return null;
            }
            initializationCurrent = undefined;
            session.status = 'ready';
            session.error = undefined;
            if (session.nodePromise === nodePromise) {
                session.nodePromise = null;
            }
            return node;
        })
        .catch((error: unknown) => {
            if (controller && session.startupController === controller) {
                session.startupController = null;
            }
            if (session.generation === generation && session.context === input.context) {
                const currentNode = session.node;
                if (currentNode) {
                    failCurrentRuntime(currentNode, error);
                } else {
                    destroyCurrentNode();
                }
                if (session.nodePromise === nodePromise) {
                    session.nodePromise = null;
                }
                setRuntimeUnavailable(error);
                logger.warn('[Yeast] Worker runtime unavailable:', error);
            }
            return null;
        });

    session.nodePromise = nodePromise;
    return nodePromise;
}

export async function ensureYeastRuntime(input: {
    context: BaseAudioContext;
    projection: readonly YeastProcessorProjectionItem[];
}): Promise<YeastWorkerResult | null> {
    recordProjection(session, input.projection);
    return ensureYeastRuntimeInternal(input);
}

export async function processYeastRuntimeBlock(input: ProcessYeastRuntimeBlockInput): Promise<MidiEvent[] | null> {
    const node = session.node;
    if (!node || session.status !== 'ready' || session.nodePromise || node.context !== input.context) {
        return null;
    }

    const generation = session.generation;
    const rackId = input.rackId ?? input.trackId;
    const routeId = input.routeId ?? input.trackId;
    try {
        return await enqueueRuntimeOperation(async () => {
            if (!isLiveRuntime(node, generation)) {
                throw new Error('Yeast Worker runtime changed during MIDI processing');
            }
            const transport = transportForRuntime(input.transport);
            const previewCapture = yeastPreviewTap.getCaptureState({ rackId, routeId, trackId: input.trackId });
            if (previewCapture.enabled) {
                rememberPreviewBinding({
                    rackId,
                    routeId,
                    trackId: input.trackId,
                    captureEpoch: previewCapture.captureEpoch,
                });
            }
            const processedEvents = await node.processBlock(
                input.events,
                input.blockStartSamples,
                input.blockEndSamples,
                transport,
                input.trackId,
                previewCapture.enabled,
                rackId,
                routeId,
                previewCapture.captureEpoch,
                input.preserveInputTrackIds
            );
            if (!isLiveRuntime(node, generation)) {
                throw new Error('Yeast Worker runtime changed during MIDI processing');
            }
            recordAcceptedOutputNotes(session, processedEvents, generation, input.trackId);
            return processedEvents;
        });
    } catch (error: unknown) {
        if (isLiveRuntime(node, generation)) {
            failCurrentRuntime(node, error);
        }
        throw error;
    }
}

async function prepareRawWorker(
    context: BaseAudioContext,
    generation: number,
    ticket: BrowserPlayStartup,
    projection: readonly YeastProcessorProjectionItem[]
): Promise<YeastWorkerResult | null> {
    const controller = new AbortController();
    const stage: NonNullable<YeastRuntimeSession['preparedWorker']> = {
        context,
        generation,
        owner: ticket,
        controller,
        raw: null,
    };
    session.preparedWorker = stage;
    session.status = 'initializing';
    session.error = undefined;
    const isStageCurrent = () =>
        session.preparedWorker === stage &&
        ticket.isCurrent() &&
        session.generation === generation &&
        session.context === context;
    try {
        const options: NonNullable<Parameters<typeof createYeastWorker>[1]> = { signal: controller.signal };
        if (ticket.allowExtendedStartup && projection.some((processor) => !processor.bypassed)) {
            options.timeoutMs = BROWSER_PLAY_STARTUP_TIMEOUT_MS;
        }
        const raw = await createYeastWorker(context, options);
        if (!isStageCurrent()) {
            raw.destroy();
            if (session.preparedWorker === stage) {
                retirePreparedWorker();
            }
            return null;
        }
        stage.raw = raw;
        return raw;
    } catch (error: unknown) {
        if (session.preparedWorker === stage) {
            const current = isStageCurrent();
            retirePreparedWorker();
            if (current) {
                setRuntimeUnavailable(error);
                logger.warn('[Yeast] Worker runtime unavailable:', error);
            }
        }
        return null;
    }
}

type QueuedTransaction = {
    input: ProcessYeastRuntimeTransactionInput;
    ticket: BrowserPlayStartup | undefined;
    preparedRaw: YeastWorkerResult | undefined;
    transactionGeneration: number;
    onlyWhileWorkerHolds: boolean;
    callTimeRecord: ProjectionRecord | null;
    rackId: string;
    routeId: string;
};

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
    const { input, ticket, preparedRaw, rackId, routeId } = state;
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
        const transport = transportForRuntime(input.transport);
        const previewCapture = yeastPreviewTap.getCaptureState({ rackId, routeId, trackId: input.trackId });
        if (previewCapture.enabled) {
            rememberPreviewBinding({
                rackId,
                routeId,
                trackId: input.trackId,
                captureEpoch: previewCapture.captureEpoch,
            });
        }
        const processedEvents = await node.processBlock(
            input.events,
            input.blockStartSamples,
            input.blockEndSamples,
            transport,
            input.trackId,
            previewCapture.enabled,
            rackId,
            routeId,
            previewCapture.captureEpoch,
            input.preserveInputTrackIds
        );
        if (!isLiveRuntime(node, generation)) {
            throw new Error('Yeast Worker runtime changed during MIDI processing');
        }
        if (ticket && !ticket.isCurrent()) {
            reconcileStaleReleases(session, processedEvents, generation, {
                prepared: preparedRaw !== undefined,
                fallbackTrackId: input.trackId,
            });
            retireStalePreparedNode(node, preparedRaw, generation);
            return null;
        }
        recordAcceptedOutputNotes(session, processedEvents, generation, input.trackId);
        return processedEvents;
    } catch (error: unknown) {
        return handleAdmittedYeastFailure(state, node, generation, error);
    }
}

function admitsYeastRoute(state: QueuedTransaction): boolean {
    const { input, ticket, preparedRaw, onlyWhileWorkerHolds } = state;
    if (onlyWhileWorkerHolds && !workerHoldsProcessorsOf(session, input.projection)) {
        return false;
    }
    if (ticket && !preparedRaw && !session.node && !session.nodePromise) {
        return false;
    }
    return true;
}

type QueuedYeastAdmission = 'admitted' | 'generation-expired' | 'rejected';

function retireMatchingPreparedWorker(preparedRaw: YeastWorkerResult | undefined): void {
    if (preparedRaw && session.preparedWorker?.raw === preparedRaw) {
        retirePreparedWorker();
    }
}

function classifyQueuedYeastAdmission(state: QueuedTransaction): QueuedYeastAdmission {
    const { input, ticket, preparedRaw, transactionGeneration } = state;
    if (session.preparedWorker && !session.preparedWorker.owner.isCurrent()) {
        retirePreparedWorker();
    }
    if (ticket && !ticket.isCurrent()) {
        retireMatchingPreparedWorker(preparedRaw);
        return 'rejected';
    }
    if (session.preparedWorker && session.preparedWorker.raw !== preparedRaw) {
        retireMatchingPreparedWorker(preparedRaw);
        return 'rejected';
    }
    if (session.context !== input.context) {
        retireMatchingPreparedWorker(preparedRaw);
        return 'rejected';
    }
    if (session.generation !== transactionGeneration) {
        retireMatchingPreparedWorker(preparedRaw);
        return 'generation-expired';
    }
    if (!admitsYeastRoute(state)) {
        return 'rejected';
    }
    return 'admitted';
}

function redeemPreparedYeastWorker(preparedRaw: YeastWorkerResult | undefined): boolean {
    if (preparedRaw) {
        const stage = session.preparedWorker;
        if (!stage || stage.raw !== preparedRaw || !stage.owner.isCurrent()) {
            if (stage?.raw === preparedRaw) {
                retirePreparedWorker();
            }
            return false;
        }
        session.preparedWorker = null;
    }
    return true;
}

type YeastTransactionAttemptResult = {
    events: MidiEvent[] | null;
    generationExpired: boolean;
};

type YeastTransactionState = {
    input: ProcessYeastRuntimeTransactionInput;
    ticket: BrowserPlayStartup | undefined;
    onlyWhileWorkerHolds: boolean;
    rackId: string;
    routeId: string;
};

async function processQueuedYeastTransaction(state: QueuedTransaction): Promise<YeastTransactionAttemptResult> {
    const { input, ticket, preparedRaw, transactionGeneration, callTimeRecord } = state;
    const admission = classifyQueuedYeastAdmission(state);
    if (admission !== 'admitted') {
        return { events: null, generationExpired: admission === 'generation-expired' };
    }
    const record = callTimeRecord ?? recordProjection(session, input.projection);
    if (!redeemPreparedYeastWorker(preparedRaw)) {
        return { events: null, generationExpired: false };
    }
    const node = await ensureYeastRuntimeInternal(
        { context: input.context, projection: record.projection },
        record,
        preparedRaw,
        preparedRaw ? ticket?.isCurrent : undefined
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
    if (!ticket.isCurrent() || !ticket.claimColdStart()) {
        return { admitted: false };
    }
    if (session.nodePromise) {
        const joined = await session.nodePromise;
        if (!joined || !ticket.isCurrent() || !isLiveRuntime(joined, transactionGeneration)) {
            return { admitted: false };
        }
        return { admitted: true };
    }
    const raw = await prepareRawWorker(input.context, transactionGeneration, ticket, input.projection);
    if (!raw) {
        return { admitted: false };
    }
    return { admitted: true, preparedRaw: raw };
}

async function runYeastTransactionAttempt(
    state: YeastTransactionState,
    transactionGeneration: number
): Promise<YeastTransactionAttemptResult> {
    let preparedRaw: YeastWorkerResult | undefined;
    if (state.ticket && !state.onlyWhileWorkerHolds && !session.node) {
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

function shouldRetryYeastTransaction(
    state: YeastTransactionState,
    result: YeastTransactionAttemptResult,
    skippedColdAdmission: boolean
): boolean {
    const { ticket, input } = state;
    if (!skippedColdAdmission || !result.generationExpired || !ticket) {
        return false;
    }
    return ticket.isCurrent() && session.context === input.context;
}

async function runYeastTransactionAttempts(
    state: YeastTransactionState,
    transactionGeneration: number,
    skippedColdAdmission: boolean
): Promise<MidiEvent[] | null> {
    const first = await runYeastTransactionAttempt(state, transactionGeneration);
    if (!shouldRetryYeastTransaction(state, first, skippedColdAdmission)) {
        return first.events;
    }
    const retry = await runYeastTransactionAttempt(state, session.generation);
    return retry.events;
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
    return runYeastTransactionAttempts(
        { input, ticket, onlyWhileWorkerHolds, rackId, routeId },
        transactionGeneration,
        skippedColdAdmission
    );
}

export async function sendYeastRuntimeAllNotesOff(nowSamples: number): Promise<void> {
    retirePreviewBindings();
    const node = session.node;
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

export function setYeastRuntimeNotesOffHandler(handler: (notesOff: YeastNotesOffPayload[]) => void): void {
    session.onNotesOff = handler;
    flushPendingNotesOff(session);
}

export function setYeastRuntimeOutputPanicHandler(handler: () => void): void {
    session.onOutputPanic = handler;
    flushPendingOutputPanic(session);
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
