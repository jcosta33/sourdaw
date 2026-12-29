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
    prepareRuntimeContext,
    trySendAllNotesOff,
    type YeastRuntimeBlockInput,
    type YeastRuntimeNodeInput,
} from './yeastRuntimeNodeLifecycle';
import {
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
import { isLiveRuntime, yeastRuntimeSession as session } from './yeastRuntimeSession';
import { migrateRetainedYeastRuntimeSession } from './yeastRuntimeSessionMigration';

import type { MidiEvent } from '../models/MidiEvent';
import type { YeastProcessorCommand } from '../models/YeastProcessorCommand';
import type { YeastProcessorProjectionItem, YeastRuntimeStatus } from '../models/YeastProcessorProjection';
import type { YeastWorkerResult } from './YeastWorkerClient';

type ProcessYeastRuntimeBlockInput = YeastRuntimeBlockInput;

type ProcessYeastRuntimeTransactionInput = ProcessYeastRuntimeBlockInput & {
    projection: readonly YeastProcessorProjectionItem[];
    /**
     * Skip the transaction, returning `null`, unless the worker already holds
     * the rack topology of `projection` (same processor ids, types and bypass
     * states, in order): the worker runs one rack, so installing another
     * settles the rack it runs and loses that rack's processor state. A change
     * of parameters alone keeps the topology, so it still delivers.
     */
    onlyWhileProjectionCurrent?: boolean;
};

type YeastRuntimeCommandResult =
    { delivered: true } | { delivered: false; reason: 'runtime-unavailable' | 'delivery-failed' };

type RuntimeProjectionAttempt = {
    record: ProjectionRecord;
    initialNode: YeastWorkerResult | null;
    initialGeneration: number;
    initialization: Promise<YeastWorkerResult | null> | null;
};

type RuntimeTransactionAttempt = {
    input: ProcessYeastRuntimeTransactionInput;
    onlyWhileWorkerHolds: boolean;
    callTimeRecord: ProjectionRecord | null;
    transactionGeneration: number;
};

migrateRetainedYeastRuntimeSession();

async function pushProjectionToNode(
    node: YeastWorkerResult,
    generation: number,
    record: ProjectionRecord
): Promise<void> {
    try {
        await node.setProjection(record.projection);
    } catch (error: unknown) {
        if (isLiveRuntime(node, generation)) {
            failCurrentRuntime(node, error);
        }
        throw error;
    }
    if (!isLiveRuntime(node, generation)) {
        throw new Error('Yeast Worker projection generation changed');
    }
    markProjectionApplied(record);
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
    await pushProjectionToNode(node, attempt.initialGeneration, attempt.record);
}

export async function applyYeastRuntimeProjection(projection: readonly YeastProcessorProjectionItem[]): Promise<void> {
    const record = recordProjection(projection);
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

export async function ensureYeastRuntime(input: YeastRuntimeNodeInput): Promise<YeastWorkerResult | null> {
    recordProjection(input.projection);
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

async function deliverRuntimeTransactionBlock(
    node: YeastWorkerResult,
    generation: number,
    record: ProjectionRecord,
    input: ProcessYeastRuntimeTransactionInput
): Promise<MidiEvent[]> {
    try {
        if (session.appliedProjectionRevision !== record.revision) {
            await node.setProjection(record.projection);
            if (!isLiveRuntime(node, generation)) {
                throw new Error('Yeast Worker projection generation changed');
            }
            markProjectionApplied(record);
        }
        return await deliverYeastRuntimeBlock(node, generation, input);
    } catch (error: unknown) {
        if (isLiveRuntime(node, generation)) {
            failCurrentRuntime(node, error);
        }
        throw error;
    }
}

async function runRuntimeTransaction(attempt: RuntimeTransactionAttempt): Promise<MidiEvent[] | null> {
    const { input, onlyWhileWorkerHolds, callTimeRecord, transactionGeneration } = attempt;
    if (session.generation !== transactionGeneration || session.context !== input.context) {
        return null;
    }
    if (onlyWhileWorkerHolds && !workerHoldsProcessorsOf(input.projection)) {
        return null;
    }
    let record = callTimeRecord;
    if (!record) {
        record = recordProjection(input.projection);
    }
    const node = await ensureRuntimeNode({ context: input.context, projection: record.projection }, record);
    if (!node || node.context !== input.context) {
        return null;
    }

    const generation = session.generation;
    if (!isLiveRuntime(node, generation)) {
        throw new Error('Yeast Worker runtime changed during MIDI processing');
    }

    return deliverRuntimeTransactionBlock(node, generation, record, input);
}

export async function processYeastRuntimeTransaction(
    input: ProcessYeastRuntimeTransactionInput
): Promise<MidiEvent[] | null> {
    // A guarded delivery is judged where earlier queued installs have landed,
    // and records its projection only once it passes.
    const onlyWhileWorkerHolds = input.onlyWhileProjectionCurrent === true;
    let callTimeRecord: ProjectionRecord | null = null;
    if (!onlyWhileWorkerHolds) {
        callTimeRecord = recordProjection(input.projection);
    }
    prepareRuntimeContext(input.context);
    const transactionGeneration = session.generation;

    return enqueueRuntimeOperation(() =>
        runRuntimeTransaction({ input, onlyWhileWorkerHolds, callTimeRecord, transactionGeneration })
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

export function destroyYeastRuntime(): void {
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
        settleRuntimeOutputNotes(session.generation);
        retirePreviewBindings(null);
        advanceRuntimeDiscontinuityEpoch();
        session.generation += 1;
        session.nodePromise = null;
        session.processTail = Promise.resolve();
        clearAppliedProjection();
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
