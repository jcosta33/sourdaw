import { logger } from '#/infra/logger/appLogger';

import {
    advanceRuntimeDiscontinuityEpoch,
    capturePreviewForBlock,
    publishWorkerPreview,
    retirePreviewBindings,
    transportForRuntime,
} from './yeastRuntimeContinuity';
import {
    collectActiveOutputNotes,
    emitNotesOff,
    recordAcceptedOutputNotes,
    recordWorkerNotesOff,
    settleRuntimeOutputNotes,
} from './yeastRuntimeOutputNotes';
import { clearAppliedProjection, markProjectionApplied, type ProjectionRecord } from './yeastRuntimeProjection';
import {
    isLiveRuntime,
    yeastRuntimeSession as session,
    type BrowserPlayStartup,
    type PendingAllNotesOff,
    type PreparedWorker,
    type ProcessYeastRuntimeBlockInput,
} from './yeastRuntimeSession';
import { createYeastWorker, type YeastWorkerResult } from './YeastWorkerClient';

import type { MidiEvent } from '../models/MidiEvent';
import type { YeastProcessorProjectionItem } from '../models/YeastProcessorProjection';

// Browser playback can spend one bounded pre-roll on a cold Worker handshake.
const BROWSER_PLAY_STARTUP_TIMEOUT_MS = 250;

type YeastRuntimeBlockInput = ProcessYeastRuntimeBlockInput;

type YeastRuntimeNodeInput = {
    context: BaseAudioContext;
    projection: readonly YeastProcessorProjectionItem[];
};

type RuntimeInitialization = {
    input: YeastRuntimeNodeInput;
    generation: number;
    nodePromise: Promise<YeastWorkerResult | null>;
};

type RuntimeProjectionInitialization = RuntimeInitialization & {
    initializationProjection: ProjectionRecord | undefined;
};

type RuntimeInitializationGuard = {
    current: (() => boolean) | undefined;
};

type InitialYeastProjection = {
    context: BaseAudioContext;
    generation: number;
    preparedRaw: YeastWorkerResult | undefined;
    initializationGuard: RuntimeInitializationGuard;
    initializationProjection: ProjectionRecord | undefined;
};

function isInitializationCurrent(input: YeastRuntimeNodeInput, generation: number): boolean {
    return session.generation === generation && session.context === input.context;
}

function destroyStaleNode(node: YeastWorkerResult): null {
    try {
        node.destroy();
    } catch (error: unknown) {
        logger.warn('[Yeast] Stale Worker runtime destroy failed:', error);
    }
    return null;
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
    const pendingAllNotesOff = session.pendingAllNotesOff;
    if (
        session.node === null &&
        pendingAllNotesOff &&
        pendingAllNotesOff.context === stage.context &&
        pendingAllNotesOff.generation === stage.generation
    ) {
        session.pendingAllNotesOff = null;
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

function retireOrdinaryStartup(): void {
    const controller = session.startupController;
    session.startupController = null;
    controller?.abort();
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

function installRuntimeTerminalHandler(
    node: YeastWorkerResult,
    generation: number,
    preparedRaw: YeastWorkerResult | undefined,
    initializationGuard: RuntimeInitializationGuard
): boolean {
    node.onTerminalError((error) => {
        if (isLiveRuntime(node, generation)) {
            if (initializationGuard.current && !initializationGuard.current()) {
                retireStalePreparedNode(node, preparedRaw, generation);
            } else {
                failCurrentRuntime(node, error);
            }
        }
    });
    return isLiveRuntime(node, generation);
}

function installRuntimeEventHandlers(node: YeastWorkerResult, generation: number): void {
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
            publishWorkerPreview(preview);
        } catch (error: unknown) {
            logger.warn('[Yeast] Preview capture failed:', error);
        }
    });
}

function takePendingAllNotesOff(input: YeastRuntimeNodeInput, generation: number): PendingAllNotesOff | null {
    const pendingAllNotesOff = session.pendingAllNotesOff;
    session.pendingAllNotesOff = null;
    if (
        !pendingAllNotesOff ||
        pendingAllNotesOff.context !== input.context ||
        pendingAllNotesOff.generation !== generation
    ) {
        return null;
    }
    return pendingAllNotesOff;
}

function markRuntimeReady(nodePromise: Promise<YeastWorkerResult | null>): void {
    session.status = 'ready';
    session.error = undefined;
    if (session.nodePromise === nodePromise) {
        session.nodePromise = null;
    }
}

async function settleInitialYeastPanic(node: YeastWorkerResult, state: InitialYeastProjection): Promise<boolean> {
    const { context, generation, preparedRaw, initializationGuard } = state;
    if (!isLiveRuntime(node, generation) || session.context !== context) {
        destroyStaleNode(node);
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
    if (initializationGuard.current && !initializationGuard.current()) {
        retireStalePreparedNode(node, preparedRaw, generation);
        return false;
    }
    return true;
}

async function completeInitialYeastProjection(
    node: YeastWorkerResult,
    state: InitialYeastProjection
): Promise<boolean> {
    const { context, generation, preparedRaw, initializationGuard, initializationProjection } = state;
    try {
        const projectionToApply = initializationProjection ?? {
            projection: session.projection,
            revision: session.projectionRevision,
        };
        await node.setProjection(projectionToApply.projection);
        if (initializationGuard.current && !initializationGuard.current()) {
            retireStalePreparedNode(node, preparedRaw, generation);
            return false;
        }
        if (isLiveRuntime(node, generation) && session.context === context) {
            markProjectionApplied(session, projectionToApply);
        }
    } catch (error: unknown) {
        if (session.node === node && session.generation === generation) {
            if (initializationGuard.current && !initializationGuard.current()) {
                retireStalePreparedNode(node, preparedRaw, generation);
            } else {
                failCurrentRuntime(node, error);
            }
        }
        return false;
    }
    return settleInitialYeastPanic(node, state);
}

async function initializeRuntimeNode(
    node: YeastWorkerResult,
    initialization: RuntimeProjectionInitialization,
    preparedRaw: YeastWorkerResult | undefined,
    initializationGuard: RuntimeInitializationGuard
): Promise<YeastWorkerResult | null> {
    const { input, generation, initializationProjection } = initialization;
    if (!isInitializationCurrent(input, generation)) {
        return destroyStaleNode(node);
    }
    session.node = node;
    if (!installRuntimeTerminalHandler(node, generation, preparedRaw, initializationGuard)) {
        return null;
    }
    installRuntimeEventHandlers(node, generation);
    if (
        !(await completeInitialYeastProjection(node, {
            context: input.context,
            generation,
            preparedRaw,
            initializationGuard,
            initializationProjection,
        }))
    ) {
        return null;
    }
    if (!isInitializationCurrent(input, generation) || session.node !== node) {
        return destroyStaleNode(node);
    }
    if (initializationGuard.current && !initializationGuard.current()) {
        retireStalePreparedNode(node, preparedRaw, generation);
        return null;
    }
    return node;
}

function handleRuntimeInitializationFailure(error: unknown, initialization: RuntimeInitialization): null {
    const { input, generation, nodePromise } = initialization;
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
}

async function ensureRuntimeNode(
    input: YeastRuntimeNodeInput,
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
    const initializationGuard: RuntimeInitializationGuard = { current: preparedIsCurrent };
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

    const nodePromise: Promise<YeastWorkerResult | null> = startup
        .then(async (node) => {
            if (session.startupController === controller) {
                session.startupController = null;
            }
            if (session.generation !== generation || session.context !== input.context) {
                return destroyStaleNode(node);
            }
            const initialized = await initializeRuntimeNode(
                node,
                { input, generation, initializationProjection, nodePromise },
                preparedRaw,
                initializationGuard
            );
            if (!initialized) {
                return null;
            }
            initializationGuard.current = undefined;
            markRuntimeReady(nodePromise);
            return initialized;
        })
        .catch((error: unknown) => {
            if (controller && session.startupController === controller) {
                session.startupController = null;
            }
            return handleRuntimeInitializationFailure(error, { input, generation, nodePromise });
        });

    session.nodePromise = nodePromise;
    return nodePromise;
}

async function prepareRawWorker(
    context: BaseAudioContext,
    generation: number,
    ticket: BrowserPlayStartup,
    projection: readonly YeastProcessorProjectionItem[]
): Promise<YeastWorkerResult | null> {
    const controller = new AbortController();
    const stage: PreparedWorker = {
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
        if (usesExtendedStartup(ticket, projection)) {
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

function usesExtendedStartup(
    ticket: BrowserPlayStartup,
    projection: readonly YeastProcessorProjectionItem[]
): boolean {
    return ticket.allowExtendedStartup && projection.some((processor) => !processor.bypassed);
}

async function processRuntimeBlockOnNode(
    node: YeastWorkerResult,
    generation: number,
    input: YeastRuntimeBlockInput
): Promise<MidiEvent[]> {
    const rackId = input.rackId ?? input.trackId;
    const routeId = input.routeId ?? input.trackId;
    const transport = transportForRuntime(input.transport);
    const previewCapture = capturePreviewForBlock({ rackId, routeId, trackId: input.trackId });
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
    return processedEvents;
}

async function deliverYeastRuntimeBlock(
    node: YeastWorkerResult,
    generation: number,
    input: YeastRuntimeBlockInput
): Promise<MidiEvent[]> {
    const processedEvents = await processRuntimeBlockOnNode(node, generation, input);
    recordAcceptedOutputNotes(session, processedEvents, generation, input.trackId);
    return processedEvents;
}

export {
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
    type YeastRuntimeBlockInput,
    type YeastRuntimeNodeInput,
};
