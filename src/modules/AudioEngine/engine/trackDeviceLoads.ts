import { logger } from '#/infra/logger/appLogger';

import {
    drainPendingPromotionReceipts,
    drainPendingPromotionWrites,
    rollbackFailedPromotion,
    type PendingDeviceLoad,
} from './trackPendingDevicePromotion';
import { discardPendingParameterWrites } from './trackPendingParameterWrites';

import type { BuiltinDeviceNode, DeviceController } from '../models/AudioEngineState';
import type { DeviceParameterWriteReceipt as WriteReceipt } from '../models/EngineDeviceCollaborators';
import type { RuntimeGrinderPresetInput } from '../models/RuntimeGrinderPreset';
import type {
    createDeviceReadinessDiagnostics,
    DeviceContentLoadOutcome,
    DeviceReadinessFailureStage,
    DeviceReadinessToken as ReadinessToken,
} from './deviceReadinessDiagnostics';

export type DeviceLoadState = 'ready' | 'pending' | 'failed';

export type TrackDeviceAddRequest = Readonly<{
    deviceId: string;
    deviceType: string;
    externalInstanceId?: string;
    precedingDeviceIds?: readonly string[];
    parameterIds?: readonly string[];
}>;

export type TrackDeviceLoadsHost = Readonly<{
    trackId: string;
    deviceNodes: () => BuiltinDeviceNode[];
    isDisposed: () => boolean;
    readinessDiagnostics: ReturnType<typeof createDeviceReadinessDiagnostics>;
    pendingDevicePromises: Set<Promise<unknown>>;
    onDeviceLoaded?: (trackId: string, device: BuiltinDeviceNode) => void;
    onDeviceRemoved?: (trackId: string, device: BuiltinDeviceNode) => void;
    reportAsyncRuntimeGraphMutation: (application: 'applied' | 'needs-reconcile', reason: string) => void;
    scheduleRebuildChain: () => void;
    writeGrinderPreset: (
        deviceId: string,
        controller: DeviceController | undefined,
        input: RuntimeGrinderPresetInput,
        receipts: readonly WriteReceipt[]
    ) => Promise<void>;
    addDevice: (request: TrackDeviceAddRequest) => boolean;
    updateBypass: (deviceId: string, bypassed: boolean) => boolean;
    destroyRejectedDeviceNode: (device: BuiltinDeviceNode) => void;
    destroyPublishedDeviceNode: (device: BuiltinDeviceNode) => void;
}>;

type InvalidatePendingDeviceLoadInput = {
    deviceId: string;
    expectedPendingLoad?: PendingDeviceLoad;
    failureStage?: DeviceReadinessFailureStage;
    abortPublished?: boolean;
    clearFailure?: boolean;
};

type PendingLoadReference = Readonly<{ deviceId: string; pendingLoad: PendingDeviceLoad }>;

type PendingDeviceReference = Readonly<{ deviceId: string; device: BuiltinDeviceNode }>;

type CompletePendingDeviceLoadInput = PendingLoadReference & Readonly<{ finalDn: BuiltinDeviceNode }>;

type FailInput = Readonly<{ deviceId: string; failedDn: BuiltinDeviceNode; replacementDn: BuiltinDeviceNode }>;

type ScheduleFailedDeviceRecoveryInput = Readonly<{ deviceId: string; replacementDn: BuiltinDeviceNode }>;

type SettleContentLoadInput = Readonly<{ deviceId: string; token: ReadinessToken; outcome: DeviceContentLoadOutcome }>;

type ContentProgressInput = PendingLoadReference &
    Readonly<{ token: ReadinessToken; epoch: number; progress: number | { type: 'activity' } }>;

type CreatePendingLoadInput = Readonly<{ parameterIds: readonly string[]; readinessToken: ReadinessToken }>;

type PendingParameterReceiptInput = PendingDeviceReference & Readonly<{ paramId: string; receipt: WriteReceipt }>;

type PendingPatchInput = PendingDeviceReference & Readonly<{ patch: Record<string, unknown> }>;

type PresetPayload = Readonly<{ input: RuntimeGrinderPresetInput; receipts: readonly WriteReceipt[] }>;

type PendingGrinderPresetInput = PendingDeviceReference & PresetPayload;

type PendingBypassInput = PendingDeviceReference & Readonly<{ bypassed: boolean }>;

type BeginDeviceReadinessInput = Readonly<{ deviceId: string; deviceType: string; requiresContent: boolean }>;

type RegisterPendingDeviceLoadInput = PendingLoadReference & Readonly<{ loadPromise: Promise<unknown> }>;

export class TrackDeviceLoadsOwner {
    private readonly _host: TrackDeviceLoadsHost;
    private readonly _deviceReadinessTokens = new Map<string, ReadinessToken>();
    private readonly _pendingGraphReadinessTokens = new Set<ReadinessToken>();
    private readonly _failedDeviceLoads = new Set<string>();
    private readonly _pendingDeviceLoads = new Map<string, PendingDeviceLoad>();
    private readonly _runtimeRecoveryAttempts = new Set<string>();

    constructor(host: TrackDeviceLoadsHost) {
        this._host = host;
    }

    public beginDeviceReadiness(input: BeginDeviceReadinessInput): ReadinessToken {
        const readinessToken = this._host.readinessDiagnostics.begin(input);
        this._deviceReadinessTokens.set(input.deviceId, readinessToken);
        return readinessToken;
    }

    public createPendingLoad(input: CreatePendingLoadInput): PendingDeviceLoad {
        return {
            abortController: new AbortController(),
            parameterIds: Object.freeze([...input.parameterIds]),
            parameterWrites: [],
            parameterReceipts: new Map(),
            receiptsDrained: false,
            readinessToken: input.readinessToken,
            resolved: false,
        };
    }

    public isPendingLoadCurrent(input: PendingLoadReference): boolean {
        return this._pendingDeviceLoads.get(input.deviceId) === input.pendingLoad && !this._host.isDisposed();
    }

    public isPlaceholderControllerCurrent(input: PendingLoadReference): boolean {
        return (
            !this._host.isDisposed() &&
            !input.pendingLoad.resolved &&
            this._pendingDeviceLoads.get(input.deviceId) === input.pendingLoad
        );
    }

    public registerPendingDeviceLoad(input: RegisterPendingDeviceLoadInput): void {
        const { deviceId, pendingLoad, loadPromise } = input;
        pendingLoad.loadPromise = loadPromise;
        this._pendingDeviceLoads.set(deviceId, pendingLoad);
        this._host.pendingDevicePromises.add(loadPromise);
        void loadPromise.finally(() => {
            if (this._pendingDeviceLoads.get(deviceId) === pendingLoad) {
                this.invalidatePendingDeviceLoad({
                    deviceId,
                    failureStage: pendingLoad.resolved ? undefined : 'node',
                });
            } else {
                this._host.pendingDevicePromises.delete(loadPromise);
            }
        });
    }

    public invalidatePendingDeviceLoad(input: InvalidatePendingDeviceLoadInput): void {
        const { deviceId, expectedPendingLoad, failureStage, abortPublished = false, clearFailure = false } = input;
        const pendingLoad = this._pendingDeviceLoads.get(deviceId);
        if (expectedPendingLoad && pendingLoad !== expectedPendingLoad) {
            return;
        }
        if (failureStage) {
            this._failedDeviceLoads.add(deviceId);
        } else if (clearFailure) {
            this._failedDeviceLoads.delete(deviceId);
        }
        if (!pendingLoad) {
            return;
        }
        this._pendingDeviceLoads.delete(deviceId);
        if (failureStage) {
            this._pendingGraphReadinessTokens.delete(pendingLoad.readinessToken);
            this._host.readinessDiagnostics.markFailed({ token: pendingLoad.readinessToken, stage: failureStage });
        } else if (!pendingLoad.resolved) {
            this._host.readinessDiagnostics.cancel(pendingLoad.readinessToken);
        }
        this.releasePendingLoad(pendingLoad, abortPublished, 'abort');
    }

    private releasePendingLoad(load: PendingDeviceLoad, abortPublished: boolean, mode: 'abort' | 'retain'): void {
        discardPendingParameterWrites(load.parameterWrites);
        load.parameterReceipts.clear();
        if (mode === 'abort' && (!load.resolved || abortPublished)) {
            load.abortController.abort();
        }
        if (load.loadPromise) {
            this._host.pendingDevicePromises.delete(load.loadPromise);
        }
    }

    private createPendingPromotionOptions(
        deviceId: string,
        pendingLoad: PendingDeviceLoad,
        finalDn: BuiltinDeviceNode
    ) {
        return {
            deviceId,
            pendingLoad,
            finalDn,
            state: { passes: 0 },
            isDisposed: () => this._host.isDisposed(),
            getPendingDeviceLoad: (id: string) => this._pendingDeviceLoads.get(id),
            deviceNodes: () => this._host.deviceNodes(),
            writeGrinderPreset: (
                id: string,
                controller: DeviceController | undefined,
                input: RuntimeGrinderPresetInput,
                receipts: readonly WriteReceipt[]
            ) => this._host.writeGrinderPreset(id, controller, input, receipts),
        };
    }

    public completePendingDeviceLoad(input: CompletePendingDeviceLoadInput): boolean {
        const { deviceId, pendingLoad, finalDn } = input;
        const isCurrentLoad = this._pendingDeviceLoads.get(deviceId) === pendingLoad;
        const index = this._host.deviceNodes().findIndex((device) => device.deviceId === deviceId);
        if (!this.isPendingLoadCurrent({ deviceId, pendingLoad }) || pendingLoad.resolved || index === -1) {
            if (isCurrentLoad && !pendingLoad.resolved) {
                this.invalidatePendingDeviceLoad({ deviceId });
            }
            this._host.destroyRejectedDeviceNode(finalDn);
            return false;
        }

        const promotionOptions = this.createPendingPromotionOptions(deviceId, pendingLoad, finalDn);
        let deviceLoadNotificationStarted = false;
        let promotionPublished = false;
        try {
            finalDn.parameterIds = pendingLoad.parameterIds;
            // Descriptors with their own placeholder controller replay before onLoaded.
            if (!drainPendingPromotionReceipts(promotionOptions)) {
                this._host.destroyRejectedDeviceNode(finalDn);
                return false;
            }
            if (!drainPendingPromotionWrites(promotionOptions)) {
                this._host.destroyRejectedDeviceNode(finalDn);
                return false;
            }
            // This owner callback reserves the next runtime graph generation
            // before the placeholder reference changes, so no caller can apply
            // a delta in the promotion/rebuild gap with the old generation.
            this._host.reportAsyncRuntimeGraphMutation(
                'applied',
                `Async device ${deviceId} promoted from its placeholder into the live graph`
            );
            if (!drainPendingPromotionWrites(promotionOptions)) {
                this._host.destroyRejectedDeviceNode(finalDn);
                return false;
            }
            const currentIndex = this._host.deviceNodes().findIndex((device) => device === pendingLoad.placeholder);
            if (currentIndex === -1) {
                this._host.destroyRejectedDeviceNode(finalDn);
                return false;
            }
            this._host.deviceNodes()[currentIndex] = finalDn;
            promotionPublished = true;
            if (this._host.onDeviceLoaded) {
                deviceLoadNotificationStarted = true;
                this._host.onDeviceLoaded(this._host.trackId, finalDn);
            }
        } catch (error) {
            rollbackFailedPromotion({
                deviceId,
                pendingLoad,
                finalDn,
                promotionPublished,
                deviceLoadNotificationStarted,
                deviceNodes: () => this._host.deviceNodes(),
                reportAsyncRuntimeGraphMutation: (application, reason) =>
                    this._host.reportAsyncRuntimeGraphMutation(application, reason),
                invalidatePendingDeviceLoad: (invalidateInput) => this.invalidatePendingDeviceLoad(invalidateInput),
                notifyDeviceRemoved: (device) => this._host.onDeviceRemoved?.(this._host.trackId, device),
                destroyRejectedDeviceNode: (device) => this._host.destroyRejectedDeviceNode(device),
            });
            throw error;
        }

        pendingLoad.resolved = true;
        this._failedDeviceLoads.delete(deviceId);
        discardPendingParameterWrites(pendingLoad.parameterWrites);
        pendingLoad.parameterReceipts.clear();
        this._host.readinessDiagnostics.markNodeReady({ token: pendingLoad.readinessToken });
        this._pendingGraphReadinessTokens.add(pendingLoad.readinessToken);
        this._host.scheduleRebuildChain();
        return true;
    }

    public failLoadedDevice(input: FailInput): boolean {
        const { deviceId, failedDn, replacementDn } = input;
        const index = this._host
            .deviceNodes()
            .findIndex((device) => device === failedDn && device.deviceId === deviceId);
        if (this._host.isDisposed() || index === -1) {
            return false;
        }

        this._failedDeviceLoads.add(deviceId);
        const readinessToken = this._deviceReadinessTokens.get(deviceId);
        if (readinessToken) {
            this._host.readinessDiagnostics.markFailed({ token: readinessToken, stage: 'runtime' });
        }
        this._host.reportAsyncRuntimeGraphMutation(
            'needs-reconcile',
            `Loaded device ${deviceId} failed at runtime and requires graph reconciliation`
        );
        replacementDn.bypassed = failedDn.bypassed;
        this._host.deviceNodes()[index] = replacementDn;
        this._pendingDeviceLoads.get(deviceId)?.abortController.abort();
        this._host.scheduleRebuildChain();
        return true;
    }

    public scheduleFailedDeviceRecovery(input: ScheduleFailedDeviceRecoveryInput): void {
        const { deviceId, replacementDn } = input;
        if (
            this._host.isDisposed() ||
            this._runtimeRecoveryAttempts.has(deviceId) ||
            !this._failedDeviceLoads.has(deviceId)
        ) {
            return;
        }
        if (!this._host.deviceNodes().some((device) => device === replacementDn && device.deviceId === deviceId)) {
            return;
        }

        this._runtimeRecoveryAttempts.add(deviceId);
        queueMicrotask(() => {
            const index = this._host
                .deviceNodes()
                .findIndex((device) => device === replacementDn && device.deviceId === deviceId);
            if (this._host.isDisposed() || !this._failedDeviceLoads.has(deviceId) || index === -1) {
                return;
            }

            const precedingDeviceIds = this._host
                .deviceNodes()
                .slice(0, index)
                .map((device) => device.deviceId);
            const { bypassed, type, parameterIds } = replacementDn;
            this._host.reportAsyncRuntimeGraphMutation(
                'needs-reconcile',
                `Recovered device ${deviceId} is rebuilding its live graph slot`
            );
            this.invalidatePendingDeviceLoad({ deviceId });
            this._host.deviceNodes().splice(index, 1);
            this._host.destroyRejectedDeviceNode(replacementDn);
            this._host.addDevice({
                deviceId,
                deviceType: type,
                externalInstanceId: undefined,
                precedingDeviceIds,
                parameterIds,
            });
            if (bypassed !== undefined) {
                this._host.updateBypass(deviceId, bypassed);
            }
        });
    }

    public timeoutPendingDeviceLoads(loadPromises: ReadonlySet<Promise<unknown>>): void {
        let graphChanged = false;
        for (const [deviceId, pendingLoad] of this._pendingDeviceLoads) {
            if (!pendingLoad.loadPromise || !loadPromises.has(pendingLoad.loadPromise)) {
                continue;
            }
            let failureStage: DeviceReadinessFailureStage = 'node';
            if (pendingLoad.resolved) {
                failureStage = this._pendingGraphReadinessTokens.has(pendingLoad.readinessToken) ? 'graph' : 'content';
                graphChanged =
                    this.rollbackPromotedDevice(pendingLoad.readinessToken, `${failureStage} readiness timed out`) ||
                    graphChanged;
            }
            this.invalidatePendingDeviceLoad({
                deviceId,
                expectedPendingLoad: pendingLoad,
                failureStage,
                abortPublished: true,
            });
        }
        if (graphChanged) {
            this._host.scheduleRebuildChain();
        }
    }

    public capturePendingDeviceLoads(): Array<{ promise: Promise<unknown>; token: ReadinessToken }> {
        const loads: Array<{ promise: Promise<unknown>; token: ReadinessToken }> = [];
        for (const pendingLoad of this._pendingDeviceLoads.values()) {
            if (pendingLoad.loadPromise) {
                loads.push({ promise: pendingLoad.loadPromise, token: pendingLoad.readinessToken });
            }
        }
        return loads;
    }

    public getDeviceLoadState(deviceId: string): DeviceLoadState {
        const readinessToken = this._deviceReadinessTokens.get(deviceId);
        if (readinessToken) {
            const readinessState = this._host.readinessDiagnostics.getLoadState(readinessToken);
            if (readinessState) {
                return readinessState;
            }
        }
        if (this._failedDeviceLoads.has(deviceId)) {
            return 'failed';
        }
        const pendingLoad = this._pendingDeviceLoads.get(deviceId);
        if (pendingLoad) {
            return pendingLoad.resolved ? 'ready' : 'pending';
        }
        return 'ready';
    }

    public rollbackPromotedDevice(readinessToken: ReadinessToken, cause = 'a live graph failure'): boolean {
        const pendingLoad = this._pendingDeviceLoads.get(readinessToken.deviceId);
        if (
            !pendingLoad ||
            pendingLoad.readinessToken !== readinessToken ||
            !pendingLoad.resolved ||
            !pendingLoad.placeholder
        ) {
            return false;
        }
        const placeholder = pendingLoad.placeholder;
        const deviceNodes = this._host.deviceNodes();
        const index = deviceNodes.findIndex(
            (device) => device.deviceId === readinessToken.deviceId && device !== placeholder
        );
        if (index === -1) {
            return false;
        }
        const failedDevice = deviceNodes[index];
        if (!failedDevice) {
            return false;
        }
        this._host.reportAsyncRuntimeGraphMutation(
            'needs-reconcile',
            `Async device promotion for ${readinessToken.deviceId} rolled back after ${cause}`
        );
        if (this._pendingDeviceLoads.get(readinessToken.deviceId) !== pendingLoad) {
            return false;
        }
        const currentIndex = this._host.deviceNodes().findIndex((device) => device === failedDevice);
        if (currentIndex === -1) {
            return false;
        }
        this._host.deviceNodes()[currentIndex] = placeholder;
        pendingLoad.abortController.abort();
        try {
            this._host.onDeviceRemoved?.(this._host.trackId, failedDevice);
        } catch (error) {
            logger.warn(`[WebAudioEngine] Device graph rollback notification failed: ${String(error)}`);
        }
        this._host.destroyPublishedDeviceNode(failedDevice);
        return true;
    }

    public markNodeReady(token: ReadinessToken): void {
        this._host.readinessDiagnostics.markNodeReady({ token });
    }
    public markGraphReady(token: ReadinessToken): void {
        this._host.readinessDiagnostics.markGraphReady({ token });
    }
    public markFailed(token: ReadinessToken, stage: DeviceReadinessFailureStage): void {
        this._host.readinessDiagnostics.markFailed({ token, stage });
    }
    public markDeviceLoadFailed(deviceId: string): void {
        this._failedDeviceLoads.add(deviceId);
    }
    public settleContentLoad(input: SettleContentLoadInput): void {
        if (input.outcome === 'failed') {
            this._failedDeviceLoads.add(input.deviceId);
        }
        this._host.readinessDiagnostics.markContentSettled({
            token: input.token,
            outcome: input.outcome,
        });
    }

    public reportContentProgress(input: ContentProgressInput): void {
        if (
            this._pendingDeviceLoads.get(input.deviceId) !== input.pendingLoad ||
            input.pendingLoad.abortController.signal.aborted
        ) {
            return;
        }
        if (typeof input.progress !== 'number') {
            this._host.readinessDiagnostics.markContentActivity({
                token: input.token,
                epoch: input.epoch,
            });
            return;
        }
        this._host.readinessDiagnostics.markContentProgress({
            token: input.token,
            epoch: input.epoch,
            progress: input.progress,
        });
    }

    public markPendingGraphReadinessReady(): void {
        for (const token of this._pendingGraphReadinessTokens) {
            this._host.readinessDiagnostics.markGraphReady({ token });
        }
    }

    public failPendingGraphReadiness(): void {
        for (const token of this._pendingGraphReadinessTokens) {
            this._failedDeviceLoads.add(token.deviceId);
            this._host.readinessDiagnostics.markFailed({ token, stage: 'graph' });
            this.rollbackPromotedDevice(token);
        }
    }

    public clearPendingGraphReadiness(): void {
        this._pendingGraphReadinessTokens.clear();
    }

    public retainParameterReceiptForPendingLoad(input: PendingParameterReceiptInput): boolean {
        const pendingLoad = this._pendingDeviceLoads.get(input.deviceId);
        if (!pendingLoad || pendingLoad.resolved || input.device !== pendingLoad.placeholder) {
            return false;
        }
        // The generic placeholder already retains one receipt per actual queued write.
        if (
            !pendingLoad.receiptsDrained &&
            !pendingLoad.parameterWrites.some((write) => 'name' in write && write.name === input.paramId) &&
            input.receipt.pending()
        ) {
            pendingLoad.parameterReceipts.set(input.paramId, input.receipt);
        }
        return true;
    }

    public queuePatchForPendingLoad(input: PendingPatchInput): boolean {
        const load = this._pendingDeviceLoads.get(input.deviceId);
        const deviceType = input.device.type.toLowerCase();
        if (
            (deviceType === 'grinder' || deviceType === 'fermenter') &&
            load &&
            !load.resolved &&
            input.device === load.placeholder
        ) {
            load.parameterWrites.push({ kind: 'patch', patch: input.patch });
            return true;
        }
        return false;
    }

    public enqueueGrinderPresetIfPending(input: PendingGrinderPresetInput): Promise<void> | null {
        const load = this._pendingDeviceLoads.get(input.deviceId);
        if (!load || load.resolved || input.device !== load.placeholder) {
            return null;
        }
        return new Promise<void>((resolve, reject) => {
            load.parameterWrites.push({
                kind: 'grinder-preset',
                input: input.input,
                receipts: input.receipts,
                resolve,
                reject,
            });
        });
    }

    public recordPendingBypassIfPending(input: PendingBypassInput): void {
        const pendingLoad = this._pendingDeviceLoads.get(input.deviceId);
        if (pendingLoad && !pendingLoad.resolved && input.device === pendingLoad.placeholder) {
            pendingLoad.bypassed = input.bypassed;
        }
    }
    public detachDeviceLoadState(deviceId: string): void {
        this.invalidatePendingDeviceLoad({ deviceId, abortPublished: true, clearFailure: true });
        const readinessToken = this._deviceReadinessTokens.get(deviceId);
        if (readinessToken) {
            this._pendingGraphReadinessTokens.delete(readinessToken);
            this._host.readinessDiagnostics.removeDevice(readinessToken);
            this._deviceReadinessTokens.delete(deviceId);
        }
        this._runtimeRecoveryAttempts.delete(deviceId);
    }

    public retireForDispose(): Array<() => void> {
        const pendingLoads = [...this._pendingDeviceLoads.values()];
        const readinessTokens = [...this._deviceReadinessTokens.values()];
        this._pendingDeviceLoads.clear();
        this._pendingGraphReadinessTokens.clear();
        this._deviceReadinessTokens.clear();
        this._failedDeviceLoads.clear();
        this._runtimeRecoveryAttempts.clear();
        for (const pendingLoad of pendingLoads) {
            this.releasePendingLoad(pendingLoad, false, 'retain');
        }
        return [
            ...pendingLoads.flatMap((pendingLoad) => [
                () => {
                    if (!pendingLoad.resolved) {
                        this._host.readinessDiagnostics.cancel(pendingLoad.readinessToken);
                    }
                },
                () => pendingLoad.abortController.abort(),
            ]),
            ...readinessTokens.map((token) => () => this._host.readinessDiagnostics.removeDevice(token)),
        ];
    }
}
