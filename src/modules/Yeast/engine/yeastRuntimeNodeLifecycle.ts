import { logger } from '#/infra/logger/appLogger';

import { createYeastWorker, type YeastWorkerResult } from './YeastWorkerClient';
import {
    advanceRuntimeDiscontinuityEpoch,
    capturePreviewForBlock,
    publishWorkerPreview,
    retirePreviewBindings,
    transportForRuntime,
} from './yeastRuntimeContinuity';
import {
    emitNotesOff,
    recordAcceptedOutputNotes,
    recordWorkerNotesOff,
    settleRuntimeOutputNotes,
} from './yeastRuntimeOutputNotes';
import { clearAppliedProjection, markProjectionApplied, type ProjectionRecord } from './yeastRuntimeProjection';
import { isLiveRuntime, yeastRuntimeSession as session } from './yeastRuntimeSession';

import type { MidiEvent, TransportInfo } from '../models/MidiEvent';
import type { YeastProcessorProjectionItem } from '../models/YeastProcessorProjection';

type YeastRuntimeBlockInput = {
    context: BaseAudioContext;
    rackId?: string;
    routeId?: string;
    trackId: string;
    events: readonly MidiEvent[];
    blockStartSamples: number;
    blockEndSamples: number;
    transport: TransportInfo;
    preserveInputTrackIds?: boolean;
};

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

function prepareRuntimeContext(context: BaseAudioContext): void {
    if (session.context !== null && session.context !== context) {
        const previousNode = session.node;
        if (previousNode) {
            invalidateCurrentRuntime(previousNode);
        } else {
            settleRuntimeOutputNotes(session.generation);
            retirePreviewBindings(null);
            advanceRuntimeDiscontinuityEpoch();
            session.generation += 1;
            session.processTail = Promise.resolve();
            clearAppliedProjection();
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
    settleRuntimeOutputNotes(session.generation);
    retirePreviewBindings(node);
    advanceRuntimeDiscontinuityEpoch();
    session.generation += 1;
    destroyCurrentNode();
    session.nodePromise = null;
    session.processTail = Promise.resolve();
    clearAppliedProjection();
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
        return true;
    } catch (error: unknown) {
        if (isLiveRuntime(node, generation)) {
            failCurrentRuntime(node, error);
        }
        return false;
    }
}

function installRuntimeTerminalHandler(node: YeastWorkerResult, generation: number): boolean {
    node.onTerminalError((error) => {
        if (isLiveRuntime(node, generation)) {
            failCurrentRuntime(node, error);
        }
    });
    return isLiveRuntime(node, generation);
}

function installRuntimeEventHandlers(node: YeastWorkerResult, generation: number): void {
    node.onNotesOff((notes) => {
        if (!isLiveRuntime(node, generation)) {
            return;
        }
        recordWorkerNotesOff(notes, generation);
        emitNotesOff(notes);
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

async function applyInitializationProjection(
    node: YeastWorkerResult,
    generation: number,
    initializationProjection: ProjectionRecord | undefined
): Promise<boolean> {
    try {
        const projectionToApply = initializationProjection ?? {
            projection: session.projection,
            revision: session.projectionRevision,
        };
        await node.setProjection(projectionToApply.projection);
        markProjectionApplied(projectionToApply);
        return true;
    } catch (error: unknown) {
        if (session.node === node && session.generation === generation) {
            failCurrentRuntime(node, error);
        }
        return false;
    }
}

function replayPendingAllNotesOff(
    node: YeastWorkerResult,
    input: YeastRuntimeNodeInput,
    generation: number
): Promise<boolean> {
    const pendingAllNotesOff = session.pendingAllNotesOff;
    session.pendingAllNotesOff = null;
    if (
        !pendingAllNotesOff ||
        pendingAllNotesOff.context !== input.context ||
        pendingAllNotesOff.generation !== generation
    ) {
        return Promise.resolve(true);
    }
    return trySendAllNotesOff(node, pendingAllNotesOff.nowSamples, generation);
}

async function initializeRuntimeNode(
    node: YeastWorkerResult,
    initialization: RuntimeProjectionInitialization
): Promise<YeastWorkerResult | null> {
    const { input, generation, initializationProjection, nodePromise } = initialization;
    if (!isInitializationCurrent(input, generation)) {
        return destroyStaleNode(node);
    }
    session.node = node;
    if (!installRuntimeTerminalHandler(node, generation)) {
        return null;
    }
    installRuntimeEventHandlers(node, generation);
    const projectionApplied = await applyInitializationProjection(node, generation, initializationProjection);
    if (!projectionApplied) {
        return null;
    }
    if (!isInitializationCurrent(input, generation) || session.node !== node) {
        return destroyStaleNode(node);
    }
    const replayAccepted = await replayPendingAllNotesOff(node, input, generation);
    if (!replayAccepted) {
        return null;
    }
    session.status = 'ready';
    session.error = undefined;
    if (session.nodePromise === nodePromise) {
        session.nodePromise = null;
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
    initializationProjection?: ProjectionRecord
): Promise<YeastWorkerResult | null> {
    prepareRuntimeContext(input.context);
    if (session.nodePromise) {
        return session.nodePromise;
    }
    if (session.node) {
        return session.node;
    }

    const generation = session.generation;
    session.status = 'initializing';
    session.error = undefined;

    const nodePromise: Promise<YeastWorkerResult | null> = createYeastWorker(input.context)
        .then((node) =>
            initializeRuntimeNode(node, {
                input,
                generation,
                initializationProjection,
                nodePromise,
            })
        )
        .catch((error: unknown) => handleRuntimeInitializationFailure(error, { input, generation, nodePromise }));

    session.nodePromise = nodePromise;
    return nodePromise;
}

async function deliverYeastRuntimeBlock(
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
    recordAcceptedOutputNotes(processedEvents, generation, input.trackId);
    return processedEvents;
}

export {
    deliverYeastRuntimeBlock,
    enqueueRuntimeOperation,
    ensureRuntimeNode,
    failCurrentRuntime,
    invalidateCurrentRuntime,
    prepareRuntimeContext,
    trySendAllNotesOff,
    type YeastRuntimeBlockInput,
    type YeastRuntimeNodeInput,
};
