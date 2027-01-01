import { type PanLawDb } from '#/utils/audioLevelLaw';
import { runAllEffects } from '#/utils/runEffects';

import { channelPeak } from './analyserFallbackMeter';
import { createTrackCrumbsWorkletLifecycle } from './createTrackCrumbsWorkletLifecycle';
import { TrackChannelStripOwner, type TrackChannelStripHost } from './trackChannelStrip';
import { TrackDeviceChainOwner, type TrackDeviceChainHost } from './trackDeviceChain';
import { TrackDeviceLoadsOwner, type DeviceLoadState, type TrackDeviceLoadsHost } from './trackDeviceLoads';
import { TrackOutputRoutingOwner, type TrackOutputRoutingHost } from './trackOutputRouting';
import { captureGrinderPresetReceipts } from './trackPendingParameterWrites';
import { RuntimeGraphMutationFailure, RuntimeGraphMutationRejected } from './trackRuntimeGraphMutation';

import type { BuiltinDeviceNode, DeviceController, SendNode, TrackChannelStrip } from '../models/AudioEngineState';
import type { DeviceParameterWriteReceipt, EngineDeviceCollaborators } from '../models/EngineDeviceCollaborators';
import type { RuntimeGraphDeviceChainDelta } from '../models/RuntimeGraphDelta';
import type { RuntimeGrinderPresetInput } from '../models/RuntimeGrinderPreset';
import type { createDeviceReadinessDiagnostics, DeviceReadinessToken } from './deviceReadinessDiagnostics';
import type { AsyncRuntimeGraphMutation } from './trackRuntimeGraphMutation';

export { RuntimeGraphMutationFailure, RuntimeGraphMutationRejected } from './trackRuntimeGraphMutation';
export type {
    AsyncRuntimeGraphMutation,
    TrackNodeRuntimeGraphMutation,
    TrackNodeRuntimeGraphRejection,
} from './trackRuntimeGraphMutation';

export type TrackNodeDeps = {
    context: AudioContext;
    masterGainNode: GainNode;
    getBusGainNode: (id: string) => GainNode | undefined;
    getTrackGainNode: (id: string) => GainNode | undefined;
    getSendsForTrack: (tId: string) => SendNode[];
    pendingDevicePromises: Set<Promise<unknown>>;
    readinessDiagnostics: ReturnType<typeof createDeviceReadinessDiagnostics>;
    /** Device construction, parameter-write receipts and reported latency, supplied by the engine's owner. */
    collaborators: EngineDeviceCollaborators;
    transportSAB?: SharedArrayBuffer;
    /** Adjustment-layer insert: when non-null for this track, `analyserNode`
     *  routes to this node instead of the track's default destination. */
    getAdjustmentBusForTrack?: (trackId: string) => AudioNode | null;
    reconnectRoutingForTrack?: (trackId: string) => void;
    onDeviceLoaded?: (trackId: string, device: BuiltinDeviceNode) => void;
    onDeviceRemoved?: (trackId: string, device: BuiltinDeviceNode) => void;
    onAsyncRuntimeGraphMutation?: (mutation: AsyncRuntimeGraphMutation) => void;
    initialPanLawDb?: PanLawDb;
};

function bindOnDeviceLoaded(callback: TrackNodeDeps['onDeviceLoaded']): TrackDeviceLoadsHost['onDeviceLoaded'] {
    if (!callback) {
        return undefined;
    }
    return (trackId, device) => callback(trackId, device);
}

function bindOnDeviceRemoved(callback: TrackNodeDeps['onDeviceRemoved']): TrackDeviceLoadsHost['onDeviceRemoved'] {
    if (!callback) {
        return undefined;
    }
    return (trackId, device) => callback(trackId, device);
}

function bindReconnectRoutingForTrack(
    callback: TrackNodeDeps['reconnectRoutingForTrack']
): TrackChannelStripHost['reconnectRoutingForTrack'] {
    if (!callback) {
        return undefined;
    }
    return (trackId) => callback(trackId);
}

export class TrackNode {
    public strip: TrackChannelStrip;
    private readonly _stripOwner: TrackChannelStripOwner;
    private readonly _routing: TrackOutputRoutingOwner;
    private readonly _loads: TrackDeviceLoadsOwner;
    private readonly _chain: TrackDeviceChainOwner;
    private _disposed = false;
    private readonly _crumbsLifecycle: ReturnType<typeof createTrackCrumbsWorkletLifecycle>;

    constructor(
        public trackId: string,
        private deps: TrackNodeDeps
    ) {
        this._stripOwner = new TrackChannelStripOwner(this.createStripHost());
        this.strip = this._stripOwner.strip;
        this._routing = new TrackOutputRoutingOwner(this.createRoutingHost());
        this._routing.routeOutput();
        this._loads = new TrackDeviceLoadsOwner(this.createLoadsHost());
        this._chain = new TrackDeviceChainOwner(this.createChainHost());
        const retirement = this._loads.crumbsRetirementState();
        this._crumbsLifecycle = createTrackCrumbsWorkletLifecycle({
            isDisposed: () => this._disposed,
            readDeviceNodes: () => this.strip.deviceNodes,
            createGain: () => this.deps.context.createGain(),
            readinessTokens: retirement.readinessTokens,
            graphReadinessTokens: retirement.graphReadinessTokens,
            pendingLoads: retirement.pendingLoads,
            failedLoads: retirement.failedLoads,
            diagnostics: () => this.deps.readinessDiagnostics,
            invalidate: (input) => this._loads.invalidatePendingDeviceLoad(input),
            disconnect: (device) => this._chain.disconnectRetiredDeviceNode(device),
            rebuild: () => this.rebuildChain(),
            addDevice: (slot, preceding) =>
                this.addDevice(slot.deviceId, slot.type, slot.externalInstanceId, preceding, slot.parameterIds),
            MutationFailure: RuntimeGraphMutationFailure,
            MutationRejected: RuntimeGraphMutationRejected,
        });
    }

    public addMidiFx(fxId: string, fxType: 'arp' | 'velocity' | 'probability'): void {
        this.strip.midiFxNodes.push({
            id: fxId,
            type: fxType,
            bypassed: false,
            parameterValues: {},
        });

        const nativeDevice = this.strip.deviceNodes.find((d) => d.type === 'external-plugin');
        if (nativeDevice?.nativeDspControls) {
            // TODO: Send command to native bridge
        }
    }

    public removeMidiFx(fxId: string): void {
        this.strip.midiFxNodes = this.strip.midiFxNodes.filter((f) => f.id !== fxId);
    }

    public updateMidiFxParam(fxId: string, paramId: string, value: number): void {
        const fx = this.strip.midiFxNodes.find((f) => f.id === fxId);
        if (fx) {
            fx.parameterValues[paramId] = value;
        }
    }

    public updateMidiFxBypass(fxId: string, bypassed: boolean): void {
        const fx = this.strip.midiFxNodes.find((f) => f.id === fxId);
        if (fx) {
            fx.bypassed = bypassed;
        }
    }

    public setGain(gain: number): void {
        this._stripOwner.setGain(gain);
    }

    public setVcaMultiplier(multiplier: number): void {
        this._stripOwner.setVcaMultiplier(multiplier);
    }

    public setPan(pan: number): void {
        this._stripOwner.setPan(pan);
    }

    public setPanLaw(panLawDb: PanLawDb): void {
        this._stripOwner.setPanLaw(panLawDb);
    }

    public scheduleGainAutomation(gain: number, time: number): void {
        this._stripOwner.scheduleGainAutomation(gain, time);
    }

    public scheduleVcaMultiplierAutomation(multiplier: number, time: number): void {
        this._stripOwner.scheduleVcaMultiplierAutomation(multiplier, time);
    }

    public schedulePanAutomation(pan: number, time: number): void {
        this._stripOwner.schedulePanAutomation(pan, time);
    }

    public scheduleSendAutomation(busId: string, level: number, time: number): void {
        this._stripOwner.scheduleSendAutomation(busId, level, time);
    }

    public cancelAutomationRamps(): void {
        this._stripOwner.cancelAutomationRamps();
    }

    public setMute(muted: boolean): void {
        this._stripOwner.setMute(muted);
    }

    public setSoloGate(gated: boolean, options?: { directOutputMuted?: boolean }): void {
        this._stripOwner.setSoloGate(gated, options);
    }

    public setNativeCarried(carried: boolean): void {
        this._stripOwner.setNativeCarried(carried);
    }

    public getPeakLevel(): number {
        const fallbackMeter = this._stripOwner.getAnalyserFallbackMeter();
        if (fallbackMeter) {
            const [leftAnalyser, rightAnalyser] = fallbackMeter.analysers;
            const [leftBuffer, rightBuffer] = fallbackMeter.buffers;
            leftAnalyser.getFloatTimeDomainData(leftBuffer);
            rightAnalyser.getFloatTimeDomainData(rightBuffer);
            return Math.max(channelPeak(leftBuffer), channelPeak(rightBuffer));
        }
        // Read-and-reset of a single f32, deliberately without Atomics — the
        // scalar-meter exception to the Atomics discipline the multi-field
        // telemetry slots follow; the worst case is one dropped peak frame,
        // never a torn value.
        const peak = this.strip.meterBuffer[0]!;
        this.strip.meterBuffer[0] = 0;
        return peak;
    }

    public setOutputRouteDelay(delaySeconds: number, options: { crossfade: boolean }): void {
        this._routing.setOutputRouteDelay(delaySeconds, options);
    }

    public getOutputRouteDelay(): number {
        return this._routing.getOutputRouteDelay();
    }

    public setOutput(outputId: string): boolean {
        return this._routing.setOutput(outputId);
    }

    public getDefaultDestination(): AudioNode {
        return this._routing.getDefaultDestination();
    }

    public routeOutput(): void {
        this._routing.routeOutput();
    }

    /** Coalesce concurrent rebuild requests into a single microtask. */
    public scheduleRebuildChain(): void {
        this._chain.scheduleRebuildChain();
    }

    public rebuildChain(): void {
        if (this._disposed) {
            return;
        }
        this._stripOwner.rebuildChain();
    }

    public timeoutPendingDeviceLoads(loadPromises: ReadonlySet<Promise<unknown>>): void {
        this._loads.timeoutPendingDeviceLoads(loadPromises);
    }

    public capturePendingDeviceLoads(): Array<{ promise: Promise<unknown>; token: DeviceReadinessToken }> {
        return this._loads.capturePendingDeviceLoads();
    }

    public getDeviceLoadState(deviceId: string): DeviceLoadState {
        return this._loads.getDeviceLoadState(deviceId);
    }

    public addDevice(
        deviceId: string,
        deviceType: string,
        externalInstanceId?: string,
        precedingDeviceIds?: readonly string[],
        parameterIds: readonly string[] = []
    ): boolean {
        return this._chain.addDevice({
            deviceId,
            deviceType,
            externalInstanceId,
            precedingDeviceIds,
            parameterIds,
        });
    }

    public retireCrumbsWorklets(token: symbol): { found: boolean; changed: boolean } {
        return this._crumbsLifecycle.retire(token);
    }

    public hasRetiredCrumbsWorklets(token: symbol): boolean {
        return this._crumbsLifecycle.has(token);
    }

    public rehydrateRetiredCrumbsWorklets(token: symbol): string[] {
        return this._crumbsLifecycle.rehydrate(token);
    }

    public removeDevice(deviceId: string): boolean {
        return this._chain.removeDevice(deviceId);
    }

    public detachTransientDevice(deviceId: string): boolean {
        return this._chain.detachTransientDevice(deviceId);
    }

    public applyDeviceChain(delta: RuntimeGraphDeviceChainDelta): boolean {
        return this._chain.applyDeviceChain(delta);
    }

    public updateParam(deviceId: string, paramId: string, value: number): void {
        const dn = this.strip.deviceNodes.find((d) => d.deviceId === deviceId);
        if (!dn || !dn.controller) {
            return;
        }
        const receipt = this.deps.collaborators.captureParameterWriteReceipt(this.trackId, deviceId, paramId);
        const complete = receipt.begin();
        dn.controller.setParam(paramId, value);
        if (
            this._loads.retainParameterReceiptForPendingLoad({
                deviceId,
                device: dn,
                paramId,
                receipt,
            })
        ) {
            return;
        }
        // Placeholders only queue; their promotion publishes the captured producer.
        // Hosted plugin IPC has no synchronous application receipt.
        if (dn.controller.ready !== false && dn.type !== 'external-plugin') {
            complete();
        }
    }

    public updatePatch(deviceId: string, patch: Record<string, unknown>): void {
        const dn = this.strip.deviceNodes.find((d) => d.deviceId === deviceId);
        if (!dn || !dn.controller) {
            return;
        }
        if (this._loads.queuePatchForPendingLoad({ deviceId, device: dn, patch })) {
            return;
        }
        dn.controller.setPatch?.(patch);
    }

    private async writeGrinderPreset(
        deviceId: string,
        controller: DeviceController | undefined,
        input: RuntimeGrinderPresetInput,
        receipts: readonly DeviceParameterWriteReceipt[]
    ): Promise<void> {
        if (!controller?.applyGrinderPreset) {
            throw new Error('Grinder preset controls are unavailable');
        }
        const completions = receipts.map((receipt) => receipt.begin());
        await controller.applyGrinderPreset(input);
        const current = this.strip.deviceNodes.find((device) => device.deviceId === deviceId);
        if (current?.controller !== controller) {
            throw new Error('Grinder was replaced during preset installation');
        }
        for (const complete of completions) {
            complete();
        }
    }

    public applyGrinderPreset(deviceId: string, input: RuntimeGrinderPresetInput): Promise<void> {
        const node = this.strip.deviceNodes.find((device) => device.deviceId === deviceId);
        if (node?.type.toLowerCase() !== 'grinder') {
            return Promise.reject(new Error('Grinder preset target is unavailable'));
        }
        const receipts = captureGrinderPresetReceipts(this.deps.collaborators, this.trackId, deviceId, input);
        const queued = this._loads.enqueueGrinderPresetIfPending({
            deviceId,
            device: node,
            input,
            receipts,
        });
        if (queued) {
            return queued;
        }
        return this.writeGrinderPreset(deviceId, node.controller, input, receipts);
    }

    public scheduleParam(deviceId: string, paramId: string, value: number, time: number): void {
        const dn = this.strip.deviceNodes.find((d) => d.deviceId === deviceId);
        if (!dn || !dn.controller) {
            return;
        }

        if (dn.controller.scheduleParam) {
            dn.controller.scheduleParam(paramId, value, time);
            return;
        }

        // MessagePort-based devices (Fermenter, Toaster, Grand Boule, etc.) schedule
        // via their internal sample-frame queue — setParam's third arg is that hint.
        const sampleFrame = Math.round(time * this.deps.context.sampleRate);
        dn.controller.setParam(paramId, value, sampleFrame);
    }

    public scheduleDeviceKeyOn(deviceId: string, pitch: number, velocity: number, time?: number): void {
        const dn = this.strip.deviceNodes.find((d) => d.deviceId === deviceId);
        dn?.controller?.keyOn?.(0, pitch, velocity, time);
    }

    public scheduleDeviceKeyOff(deviceId: string, pitch: number, velocity: number, time?: number): void {
        const dn = this.strip.deviceNodes.find((d) => d.deviceId === deviceId);
        dn?.controller?.keyOff?.(0, pitch, velocity, time);
    }

    public updateBypass(deviceId: string, bypassed: boolean): boolean {
        return this._chain.updateBypass(deviceId, bypassed);
    }

    public dispose(): void {
        if (this._disposed) {
            return;
        }
        this._disposed = true;
        this._chain.retireForDispose();
        const devices = [...this.strip.deviceNodes];
        const loadEffects = this._loads.retireForDispose();
        this.strip.deviceNodes = [];
        const routingEffects = this._routing.retireForDispose();
        const stripEffects = this._stripOwner.retireForDispose();

        // Keep each required attempt at this level so errors retain effect order.
        const effects = [
            ...loadEffects,
            ...stripEffects.nodeDisconnects,
            ...routingEffects,
            ...stripEffects.gateDisconnects,
            ...stripEffects.meterEffects,
            ...stripEffects.fallbackMeterEffects,
            ...this._chain.deviceDisposeEffects(devices),
        ];
        runAllEffects(effects);
    }

    /** Disposes the strip of a track that left the project, announcing each device it held as leaving too. */
    public disposeLeavingProject(): void {
        const devices = [...this.strip.deviceNodes];
        // A disposal aggregate remains one failure here; notification failures follow it.
        runAllEffects([() => this.dispose(), ...this._chain.leavingProjectAnnouncementEffects(devices)]);
    }

    private reportAsyncRuntimeGraphMutation(
        application: AsyncRuntimeGraphMutation['application'],
        reason: string
    ): void {
        this.deps.onAsyncRuntimeGraphMutation?.(Object.freeze({ application, reason }));
    }

    private createStripHost(): TrackChannelStripHost {
        return {
            trackId: this.trackId,
            context: this.deps.context,
            getSendsForTrack: (trackId) => this.deps.getSendsForTrack(trackId),
            getBusGainNode: (id) => this.deps.getBusGainNode(id),
            reconnectRoutingForTrack: bindReconnectRoutingForTrack(this.deps.reconnectRoutingForTrack),
            routeOutput: () => this._routing.routeOutput(),
            initialPanLawDb: this.deps.initialPanLawDb,
        };
    }

    private createRoutingHost(): TrackOutputRoutingHost {
        return {
            context: this.deps.context,
            trackId: this.trackId,
            strip: this.strip,
            masterGainNode: this.deps.masterGainNode,
            getBusGainNode: (id) => this.deps.getBusGainNode(id),
            getTrackGainNode: (id) => this.deps.getTrackGainNode(id),
            getAdjustmentBusForTrack: (trackId) => this.deps.getAdjustmentBusForTrack?.(trackId) ?? null,
        };
    }

    private createLoadsHost(): TrackDeviceLoadsHost {
        return {
            trackId: this.trackId,
            deviceNodes: () => this.strip.deviceNodes,
            isDisposed: () => this._disposed,
            readinessDiagnostics: this.deps.readinessDiagnostics,
            pendingDevicePromises: this.deps.pendingDevicePromises,
            onDeviceLoaded: bindOnDeviceLoaded(this.deps.onDeviceLoaded),
            onDeviceRemoved: bindOnDeviceRemoved(this.deps.onDeviceRemoved),
            reportAsyncRuntimeGraphMutation: (application, reason) =>
                this.reportAsyncRuntimeGraphMutation(application, reason),
            scheduleRebuildChain: () => this.scheduleRebuildChain(),
            writeGrinderPreset: (deviceId, controller, input, receipts) =>
                this.writeGrinderPreset(deviceId, controller, input, receipts),
            addDevice: (request) =>
                this.addDevice(
                    request.deviceId,
                    request.deviceType,
                    request.externalInstanceId,
                    request.precedingDeviceIds,
                    request.parameterIds
                ),
            updateBypass: (deviceId, bypassed) => this.updateBypass(deviceId, bypassed),
            destroyRejectedDeviceNode: (device) => this._chain.destroyRejectedDeviceNode(device),
            destroyPublishedDeviceNode: (device) => this._chain.destroyPublishedDeviceNode(device),
        };
    }

    private createChainHost(): TrackDeviceChainHost {
        return {
            trackId: this.trackId,
            context: this.deps.context,
            strip: this.strip,
            isDisposed: () => this._disposed,
            collaborators: this.deps.collaborators,
            transportSAB: this.deps.transportSAB,
            loads: this._loads,
            rebuildChain: () => this.rebuildChain(),
            scheduleRebuildChain: () => this.scheduleRebuildChain(),
            onDeviceRemoved: bindOnDeviceRemoved(this.deps.onDeviceRemoved),
        };
    }
}
