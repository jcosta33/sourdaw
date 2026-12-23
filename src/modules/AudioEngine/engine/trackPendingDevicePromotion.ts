import { logger } from '#/infra/logger/appLogger';

import {
    discardPendingParameterWrites,
    replayPendingParameterWrite,
    type PendingParameterWrite,
} from './trackPendingParameterWrites';

import type { BuiltinDeviceNode, DeviceController } from '../models/AudioEngineState';
import type { DeviceParameterWriteReceipt } from '../models/EngineDeviceCollaborators';
import type { RuntimeGrinderPresetInput } from '../models/RuntimeGrinderPreset';
import type { DeviceReadinessFailureStage, DeviceReadinessToken } from './deviceReadinessDiagnostics';

/**
 * Bounds reentrant drain passes while promoting a pending device placeholder.
 * Pass 1 drains an arbitrarily large initial queue; subsequent passes absorb
 * finite reentrant cascades while failing closed on unbounded self-reentry.
 */
const MAX_PENDING_PROMOTION_REPLAY_PASSES = 32;

export type PendingDeviceLoad = {
    abortController: AbortController;
    bypassed?: boolean;
    parameterIds: readonly string[];
    parameterWrites: PendingParameterWrite[];
    parameterReceipts: Map<string, DeviceParameterWriteReceipt>;
    receiptsDrained: boolean;
    loadPromise?: Promise<unknown>;
    placeholder?: BuiltinDeviceNode;
    readinessToken: DeviceReadinessToken;
    resolved: boolean;
};

type CreatePlaceholderControllerOptions = {
    trackId: string;
    deviceId: string;
    pendingLoad: PendingDeviceLoad;
    controller?: DeviceController;
    isLoadCurrent: () => boolean;
    captureParameterWriteReceipt: (trackId: string, deviceId: string, name: string) => DeviceParameterWriteReceipt;
};

type PendingPromotionContext = {
    deviceId: string;
    pendingLoad: PendingDeviceLoad;
    isDisposed: () => boolean;
    getPendingDeviceLoad: (deviceId: string) => PendingDeviceLoad | undefined;
    deviceNodes: () => BuiltinDeviceNode[];
};

type DrainPendingPromotionWritesOptions = PendingPromotionContext & {
    finalDn: BuiltinDeviceNode;
    state: { passes: number };
    writeGrinderPreset: (
        deviceId: string,
        controller: DeviceController | undefined,
        input: RuntimeGrinderPresetInput,
        receipts: readonly DeviceParameterWriteReceipt[]
    ) => Promise<void>;
};

type RollbackFailedPromotionOptions = {
    deviceId: string;
    pendingLoad: PendingDeviceLoad;
    finalDn: BuiltinDeviceNode;
    promotionPublished: boolean;
    deviceLoadNotificationStarted: boolean;
    deviceNodes: () => BuiltinDeviceNode[];
    reportAsyncRuntimeGraphMutation: (application: 'applied' | 'needs-reconcile', reason: string) => void;
    invalidatePendingDeviceLoad: (input: {
        deviceId: string;
        expectedPendingLoad?: PendingDeviceLoad;
        failureStage?: DeviceReadinessFailureStage;
    }) => void;
    notifyDeviceRemoved: (device: BuiltinDeviceNode) => void;
    destroyRejectedDeviceNode: (device: BuiltinDeviceNode) => void;
};

export type CompletePendingDeviceLoadOptions = {
    deviceId: string;
    pendingLoad: PendingDeviceLoad;
    finalDn: BuiltinDeviceNode;
    isDisposed: () => boolean;
    getPendingDeviceLoad: (deviceId: string) => PendingDeviceLoad | undefined;
    deviceNodes: () => BuiltinDeviceNode[];
    reportAsyncRuntimeGraphMutation: (application: 'applied' | 'needs-reconcile', reason: string) => void;
    invalidatePendingDeviceLoad: (input: {
        deviceId: string;
        expectedPendingLoad?: PendingDeviceLoad;
        failureStage?: DeviceReadinessFailureStage;
    }) => void;
    writeGrinderPreset: (
        deviceId: string,
        controller: DeviceController | undefined,
        input: RuntimeGrinderPresetInput,
        receipts: readonly DeviceParameterWriteReceipt[]
    ) => Promise<void>;
    hasDeviceLoadedListener: () => boolean;
    notifyDeviceLoaded: (device: BuiltinDeviceNode) => void;
    notifyDeviceRemoved: (device: BuiltinDeviceNode) => void;
    destroyRejectedDeviceNode: (device: BuiltinDeviceNode) => void;
    clearFailedDeviceLoad: (deviceId: string) => void;
    markNodeReady: (token: DeviceReadinessToken) => void;
    scheduleRebuildChain: () => void;
};

export function managesPlaceholderController(deviceType: string, controller: DeviceController | undefined): boolean {
    // Grinder's scalar, patch and grouped writes must share the same promotion queue.
    return deviceType === 'grinder' || controller === undefined;
}

export function createPlaceholderController({
    trackId,
    deviceId,
    pendingLoad,
    controller,
    isLoadCurrent,
    captureParameterWriteReceipt,
}: CreatePlaceholderControllerOptions): DeviceController {
    return {
        ...controller,
        ready: false,
        setParam: (name, value, sampleFrame) => {
            if (!isLoadCurrent()) {
                return;
            }
            if (sampleFrame !== undefined && Number.isSafeInteger(sampleFrame) && sampleFrame >= 0) {
                pendingLoad.parameterWrites.push(Object.freeze({ kind: 'scheduled', name, value, sampleFrame }));
                return;
            }
            const receipt = captureParameterWriteReceipt(trackId, deviceId, name);
            receipt.pending();
            const previous = pendingLoad.parameterWrites.at(-1);
            if (previous?.kind === 'immediate' && previous.name === name) {
                pendingLoad.parameterWrites[pendingLoad.parameterWrites.length - 1] = Object.freeze({
                    kind: 'immediate',
                    name,
                    value,
                    receipt,
                });
                return;
            }
            pendingLoad.parameterWrites.push(
                Object.freeze({
                    kind: 'immediate',
                    name,
                    value,
                    receipt,
                })
            );
        },
    };
}

function isPendingPromotionCurrent(context: PendingPromotionContext): boolean {
    return (
        !context.isDisposed() &&
        context.getPendingDeviceLoad(context.deviceId) === context.pendingLoad &&
        !context.pendingLoad.resolved &&
        context.deviceNodes().some((device) => device === context.pendingLoad.placeholder)
    );
}

function hasPendingPromotionWork(pendingLoad: PendingDeviceLoad): boolean {
    return pendingLoad.parameterWrites.length > 0 || pendingLoad.bypassed !== undefined;
}

function drainPendingPromotionReceipts(context: PendingPromotionContext): boolean {
    const { pendingLoad } = context;
    pendingLoad.receiptsDrained = true;
    if (pendingLoad.parameterReceipts.size === 0) {
        return true;
    }
    const receipts = [...pendingLoad.parameterReceipts.values()];
    pendingLoad.parameterReceipts.clear();
    for (const receipt of receipts) {
        if (!isPendingPromotionCurrent(context)) {
            return false;
        }
        receipt.begin()();
    }
    return true;
}

function drainSinglePromotionWriteBatch(options: DrainPendingPromotionWritesOptions): boolean {
    const { deviceId, pendingLoad, finalDn, writeGrinderPreset } = options;
    const writes = pendingLoad.parameterWrites.splice(0);
    for (const [i, write] of writes.entries()) {
        if (!isPendingPromotionCurrent(options)) {
            discardPendingParameterWrites(writes.slice(i));
            return false;
        }
        try {
            replayPendingParameterWrite(finalDn.controller, write, (input, receipts) =>
                writeGrinderPreset(deviceId, finalDn.controller, input, receipts)
            );
        } catch (error) {
            discardPendingParameterWrites(writes.slice(i + 1));
            throw error;
        }
    }
    return true;
}

function drainPendingPromotionWrites(options: DrainPendingPromotionWritesOptions): boolean {
    const { deviceId, pendingLoad, finalDn, state } = options;
    while (hasPendingPromotionWork(pendingLoad)) {
        if (state.passes >= MAX_PENDING_PROMOTION_REPLAY_PASSES) {
            throw new Error(`Pending device ${deviceId} exceeded maximum reentrant promotion replay passes`);
        }
        state.passes += 1;
        if (pendingLoad.parameterWrites.length > 0) {
            if (!drainSinglePromotionWriteBatch(options)) {
                return false;
            }
            continue;
        }
        if (pendingLoad.bypassed !== undefined) {
            if (!isPendingPromotionCurrent(options)) {
                return false;
            }
            const nextBypass = pendingLoad.bypassed;
            pendingLoad.bypassed = undefined;
            finalDn.controller?.setBypass?.(nextBypass);
            finalDn.bypassed = nextBypass;
        }
    }
    return isPendingPromotionCurrent(options);
}

function rollbackFailedPromotion({
    deviceId,
    pendingLoad,
    finalDn,
    promotionPublished,
    deviceLoadNotificationStarted,
    deviceNodes,
    reportAsyncRuntimeGraphMutation,
    invalidatePendingDeviceLoad,
    notifyDeviceRemoved,
    destroyRejectedDeviceNode,
}: RollbackFailedPromotionOptions): void {
    if (promotionPublished) {
        reportAsyncRuntimeGraphMutation(
            'needs-reconcile',
            `Async device ${deviceId} promotion failed after a live graph mutation`
        );
        const nodes = deviceNodes();
        const rollbackIndex = nodes.indexOf(finalDn);
        if (rollbackIndex === -1) {
            invalidatePendingDeviceLoad({
                deviceId,
                expectedPendingLoad: pendingLoad,
                failureStage: 'node',
            });
            return;
        }
        if (pendingLoad.placeholder) {
            nodes[rollbackIndex] = pendingLoad.placeholder;
        }
    }
    if (deviceLoadNotificationStarted) {
        try {
            notifyDeviceRemoved(finalDn);
        } catch (rollbackError) {
            logger.warn(`[WebAudioEngine] Device promotion rollback failed: ${String(rollbackError)}`);
        }
    }
    invalidatePendingDeviceLoad({ deviceId, expectedPendingLoad: pendingLoad, failureStage: 'node' });
    destroyRejectedDeviceNode(finalDn);
}

function canStartPendingDevicePromotion(options: CompletePendingDeviceLoadOptions): boolean {
    const { deviceId, pendingLoad, isDisposed, getPendingDeviceLoad, deviceNodes, invalidatePendingDeviceLoad } =
        options;
    const isCurrentLoad = getPendingDeviceLoad(deviceId) === pendingLoad;
    const index = deviceNodes().findIndex((device) => device.deviceId === deviceId);
    if (!isDisposed() && isCurrentLoad && !pendingLoad.resolved && index !== -1) {
        return true;
    }
    if (isCurrentLoad && !pendingLoad.resolved) {
        invalidatePendingDeviceLoad({ deviceId });
    }
    return false;
}

function finalizePendingDevicePromotion(options: CompletePendingDeviceLoadOptions): void {
    const { deviceId, pendingLoad, clearFailedDeviceLoad, markNodeReady, scheduleRebuildChain } = options;
    pendingLoad.resolved = true;
    clearFailedDeviceLoad(deviceId);
    discardPendingParameterWrites(pendingLoad.parameterWrites);
    pendingLoad.parameterReceipts.clear();
    markNodeReady(pendingLoad.readinessToken);
    scheduleRebuildChain();
}

type PromotionProgress = {
    promotionPublished: boolean;
    deviceLoadNotificationStarted: boolean;
};

function runPendingDevicePromotion(options: CompletePendingDeviceLoadOptions, progress: PromotionProgress): boolean {
    const {
        deviceId,
        pendingLoad,
        finalDn,
        isDisposed,
        getPendingDeviceLoad,
        deviceNodes,
        reportAsyncRuntimeGraphMutation,
        writeGrinderPreset,
        hasDeviceLoadedListener,
        notifyDeviceLoaded,
        destroyRejectedDeviceNode,
    } = options;
    const promotionContext: PendingPromotionContext = {
        deviceId,
        pendingLoad,
        isDisposed,
        getPendingDeviceLoad,
        deviceNodes,
    };
    const writeOptions: DrainPendingPromotionWritesOptions = {
        ...promotionContext,
        finalDn,
        state: { passes: 0 },
        writeGrinderPreset,
    };
    finalDn.parameterIds = pendingLoad.parameterIds;
    // Descriptors with their own placeholder controller replay before onLoaded.
    if (!drainPendingPromotionReceipts(promotionContext)) {
        destroyRejectedDeviceNode(finalDn);
        return false;
    }
    if (!drainPendingPromotionWrites(writeOptions)) {
        destroyRejectedDeviceNode(finalDn);
        return false;
    }
    // This owner callback reserves the next runtime graph generation
    // before the placeholder reference changes, so no caller can apply
    // a delta in the promotion/rebuild gap with the old generation.
    reportAsyncRuntimeGraphMutation(
        'applied',
        `Async device ${deviceId} promoted from its placeholder into the live graph`
    );
    if (!drainPendingPromotionWrites(writeOptions)) {
        destroyRejectedDeviceNode(finalDn);
        return false;
    }
    const nodes = deviceNodes();
    const currentIndex = nodes.findIndex((device) => device === pendingLoad.placeholder);
    if (currentIndex === -1) {
        destroyRejectedDeviceNode(finalDn);
        return false;
    }
    nodes[currentIndex] = finalDn;
    progress.promotionPublished = true;
    if (hasDeviceLoadedListener()) {
        progress.deviceLoadNotificationStarted = true;
        notifyDeviceLoaded(finalDn);
    }
    return true;
}

export function completePendingDeviceLoad(options: CompletePendingDeviceLoadOptions): boolean {
    const {
        deviceId,
        pendingLoad,
        finalDn,
        deviceNodes,
        reportAsyncRuntimeGraphMutation,
        invalidatePendingDeviceLoad,
        notifyDeviceRemoved,
        destroyRejectedDeviceNode,
    } = options;
    if (!canStartPendingDevicePromotion(options)) {
        destroyRejectedDeviceNode(finalDn);
        return false;
    }

    const progress: PromotionProgress = {
        promotionPublished: false,
        deviceLoadNotificationStarted: false,
    };
    try {
        if (!runPendingDevicePromotion(options, progress)) {
            return false;
        }
    } catch (error) {
        rollbackFailedPromotion({
            deviceId,
            pendingLoad,
            finalDn,
            promotionPublished: progress.promotionPublished,
            deviceLoadNotificationStarted: progress.deviceLoadNotificationStarted,
            deviceNodes,
            reportAsyncRuntimeGraphMutation,
            invalidatePendingDeviceLoad,
            notifyDeviceRemoved,
            destroyRejectedDeviceNode,
        });
        throw error;
    }

    finalizePendingDevicePromotion(options);
    return true;
}
