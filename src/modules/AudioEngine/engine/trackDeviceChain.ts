import { logger } from '#/infra/logger/appLogger';

import { projectPersistentRuntimeDevices } from '../services/matchesRuntimeDeviceChainTopology';

import { getAudioDeviceRuntimeSink } from './audioDeviceRuntimeSink';
import { constructDevice, type TrackDeviceConstructionHost } from './trackDeviceConstruction';
import { RuntimeGraphMutationFailure, RuntimeGraphMutationRejected } from './trackRuntimeGraphMutation';
import { findReleasedWasmDescriptor } from './wasmDeviceRegistry';

import type { BuiltinDeviceNode, TrackChannelStrip } from '../models/AudioEngineState';
import type { EngineDeviceCollaborators } from '../models/EngineDeviceCollaborators';
import type { RuntimeGraphDeltaDevice, RuntimeGraphDeviceChainDelta } from '../models/RuntimeGraphDelta';
import type { DeviceReadinessToken } from './deviceReadinessDiagnostics';
import type { TrackDeviceAddRequest, TrackDeviceLoadsOwner } from './trackDeviceLoads';

export type TrackDeviceChainHost = Readonly<{
    trackId: string;
    context: AudioContext;
    strip: TrackChannelStrip;
    isDisposed: () => boolean;
    collaborators: EngineDeviceCollaborators;
    transportSAB?: SharedArrayBuffer;
    loads: TrackDeviceLoadsOwner;
    rebuildChain: () => void;
    scheduleRebuildChain: () => void;
    onDeviceRemoved?: (trackId: string, device: BuiltinDeviceNode) => void;
}>;

export class TrackDeviceChainOwner {
    private readonly _host: TrackDeviceChainHost;
    // §88.3 — async plugin loads each resolve with a rebuildChain() call;
    // firing multiple of these in the same microtask produced overlapping
    // disconnect/reconnect sweeps. `_rebuildScheduled` coalesces them so at
    // most one rebuild runs per microtask turn.
    private _rebuildScheduled = false;

    constructor(host: TrackDeviceChainHost) {
        this._host = host;
    }

    public addDevice(input: TrackDeviceAddRequest): boolean {
        const { deviceId, deviceType, externalInstanceId, precedingDeviceIds, parameterIds = [] } = input;
        if (this._host.isDisposed()) {
            return false;
        }
        if (this._host.strip.deviceNodes.some((device) => device.deviceId === deviceId)) {
            logger.debug(`Device ${deviceId} already exists on track ${this._host.trackId}`);
            return false;
        }

        const descriptor = findReleasedWasmDescriptor(deviceType, this._host.collaborators.isFaustModule);
        const readinessToken = this._host.loads.beginDeviceReadiness({
            deviceId,
            deviceType,
            requiresContent: descriptor?.requiresContent ?? false,
        });
        const constructed = constructDevice({
            context: this._host.context,
            trackId: this._host.trackId,
            deviceId,
            deviceType,
            externalInstanceId,
            parameterIds,
            readinessToken,
            descriptor,
            transportSAB: this._host.transportSAB,
            collaborators: this._host.collaborators,
            host: this.createConstructionHost(),
        });
        if (constructed.kind === 'unavailable') {
            this._host.loads.markFailed(readinessToken, 'node');
            return false;
        }
        if (constructed.kind === 'pending-device') {
            this._host.loads.registerPendingDeviceLoad({
                deviceId,
                pendingLoad: constructed.pendingLoad,
                loadPromise: constructed.loadPromise,
            });
        }

        const dn = constructed.device;
        dn.parameterIds = Object.freeze([...parameterIds]);
        dn.externalInstanceId = externalInstanceId;
        const targetIndex = this.insertDeviceAt(dn, precedingDeviceIds);
        if (constructed.kind === 'pending-device') {
            return this.completeAsyncDeviceAdd(dn, deviceId);
        }
        return this.completeSyncDeviceAdd(dn, targetIndex, deviceId, readinessToken);
    }

    private createConstructionHost(): TrackDeviceConstructionHost {
        return {
            scheduleRebuildChain: () => this._host.scheduleRebuildChain(),
            markNodeFailed: (token) => this._host.loads.markFailed(token, 'node'),
            createPendingLoad: (input) => this._host.loads.createPendingLoad(input),
            isPendingLoadCurrent: (input) => this._host.loads.isPendingLoadCurrent(input),
            isPlaceholderControllerCurrent: (input) => this._host.loads.isPlaceholderControllerCurrent(input),
            completePendingDeviceLoad: (input) => this._host.loads.completePendingDeviceLoad(input),
            settleContentLoad: (input) => this._host.loads.settleContentLoad(input),
            reportContentProgress: (input) => this._host.loads.reportContentProgress(input),
            failLoadedDevice: (input) => this._host.loads.failLoadedDevice(input),
            scheduleFailedDeviceRecovery: (input) => this._host.loads.scheduleFailedDeviceRecovery(input),
        };
    }

    private insertDeviceAt(device: BuiltinDeviceNode, precedingDeviceIds?: readonly string[]): number {
        let targetIndex = this._host.strip.deviceNodes.length;
        if (precedingDeviceIds !== undefined) {
            const precedingIds = new Set(precedingDeviceIds);
            targetIndex = 0;
            for (const [index, existingDevice] of this._host.strip.deviceNodes.entries()) {
                if (precedingIds.has(existingDevice.deviceId)) {
                    targetIndex = index + 1;
                }
            }
        }
        this._host.strip.deviceNodes.splice(targetIndex, 0, device);
        return targetIndex;
    }

    private completeAsyncDeviceAdd(device: BuiltinDeviceNode, deviceId: string): boolean {
        try {
            this._host.rebuildChain();
        } catch (error) {
            try {
                this._host.loads.invalidatePendingDeviceLoad({ deviceId, failureStage: 'graph' });
                this._host.strip.deviceNodes = this._host.strip.deviceNodes.filter(
                    (candidate) => candidate.deviceId !== deviceId
                );
                this.destroyRejectedDeviceNode(device);
                this._host.rebuildChain();
            } catch (rollbackError) {
                this.throwUncompensatedDeviceAddFailure(deviceId, error, rollbackError);
            }
            throw error;
        }
        return true;
    }

    private completeSyncDeviceAdd(
        device: BuiltinDeviceNode,
        targetIndex: number,
        deviceId: string,
        readinessToken: DeviceReadinessToken
    ): boolean {
        this._host.loads.markNodeReady(readinessToken);
        try {
            this._host.rebuildChain();
            this._host.loads.markGraphReady(readinessToken);
        } catch (error) {
            this._host.loads.markDeviceLoadFailed(deviceId);
            try {
                this._host.loads.markFailed(readinessToken, 'graph');
                this._host.strip.deviceNodes.splice(targetIndex, 1);
                this.destroyRejectedDeviceNode(device);
                this._host.rebuildChain();
            } catch (rollbackError) {
                this.throwUncompensatedDeviceAddFailure(deviceId, error, rollbackError);
            }
            throw error;
        }
        return true;
    }

    private throwUncompensatedDeviceAddFailure(deviceId: string, error: unknown, rollbackError: unknown): never {
        throw new RuntimeGraphMutationFailure(
            Object.freeze({
                application: 'needs-reconcile',
                reason: `Device ${deviceId} was added before its live graph rebuild and rollback failed`,
            }),
            error,
            rollbackError
        );
    }

    /** Removes a device that has left the project, and announces that it left. */
    public removeDevice(deviceId: string): boolean {
        return this.detachDevice(deviceId, true);
    }

    /** Detaches a device during runtime rollback without announcing `audioDevice.removed`. */
    public detachTransientDevice(deviceId: string): boolean {
        return this.detachDevice(deviceId, false);
    }

    // `audioDevice.removed` tells the owning modules a device left the project,
    // so they drop its sessions and the edits queued while it loaded. Only the
    // callers that know the device is leaving announce it: a removal, a chain
    // replacement for the ids missing from its result, and a removed track's
    // strip. The node itself never does, because the engine also tears nodes
    // down for its own reasons (runtime recovery, timeout, rollback, a graph
    // reset) while the device stays in the project, whatever its load state.
    private announceDeviceLeftProject(device: BuiltinDeviceNode): void {
        getAudioDeviceRuntimeSink().emitDeviceRemoved({ deviceId: device.deviceId, deviceType: device.type });
    }

    private detachDevice(deviceId: string, leavesProject: boolean): boolean {
        this._host.loads.detachDeviceLoadState(deviceId);
        const dn = this._host.strip.deviceNodes.find((device) => device.deviceId === deviceId);
        if (!dn) {
            return false;
        }

        this._host.strip.deviceNodes = this._host.strip.deviceNodes.filter((device) => device.deviceId !== deviceId);
        if (leavesProject) {
            this.announceDeviceLeftProject(dn);
        }
        try {
            this._host.onDeviceRemoved?.(this._host.trackId, dn);
            this.destroyPublishedDeviceNode(dn);
            this._host.rebuildChain();
        } catch (error) {
            throw new RuntimeGraphMutationFailure(
                Object.freeze({
                    application: 'needs-reconcile',
                    reason: `Device ${deviceId} was removed before its live graph rebuild failed`,
                }),
                error
            );
        }
        return true;
    }

    /** Applies one compiler-validated, ordered device-chain transition. */
    public applyDeviceChain(delta: RuntimeGraphDeviceChainDelta): boolean {
        const beforeIds = new Set(delta.before.devices.map((device) => device.id));
        const afterIds = new Set(delta.after.devices.map((device) => device.id));
        if (delta.operation === 'add-device') {
            return this.applyAddDeviceDelta(delta, beforeIds);
        }
        if (delta.operation === 'remove-device') {
            return this.applyRemoveDeviceDelta(delta, afterIds);
        }

        const persistentAfterDevices = projectPersistentRuntimeDevices(delta.after.devices);
        if (delta.operation === 'replace-device-chain') {
            return this.replaceDeviceChain(delta, persistentAfterDevices, afterIds);
        }
        return this.reorderDeviceChain(delta, persistentAfterDevices);
    }

    private applyAddDeviceDelta(delta: RuntimeGraphDeviceChainDelta, beforeIds: Set<string>): boolean {
        const added = delta.after.devices.find((device) => !beforeIds.has(device.id));
        if (!added) {
            throw new RuntimeGraphMutationRejected('Compiled device add has no inserted device', delta);
        }
        const insertionIndex = delta.after.devices.findIndex((device) => device.id === added.id);
        return this.addDevice({
            deviceId: added.id,
            deviceType: added.type,
            externalInstanceId: added.externalInstanceId,
            precedingDeviceIds: delta.after.devices.slice(0, insertionIndex).map((device) => device.id),
            parameterIds: added.parameterIds,
        });
    }

    private applyRemoveDeviceDelta(delta: RuntimeGraphDeviceChainDelta, afterIds: Set<string>): boolean {
        const removed = delta.before.devices.find((device) => !afterIds.has(device.id));
        if (!removed) {
            throw new RuntimeGraphMutationRejected('Compiled device removal has no removed device', delta);
        }
        return this.removeDevice(removed.id);
    }

    private replaceDeviceChain(
        delta: RuntimeGraphDeviceChainDelta,
        persistentAfterDevices: readonly RuntimeGraphDeltaDevice[],
        afterIds: Set<string>
    ): boolean {
        let changed = false;
        try {
            // The replacement rebuilds every slot, but an id the new chain
            // keeps is the same device staying in the project.
            for (const device of [...this._host.strip.deviceNodes]) {
                changed = this.detachDevice(device.deviceId, !afterIds.has(device.deviceId)) || changed;
            }
            for (const device of persistentAfterDevices) {
                const added = this.addDevice({
                    deviceId: device.id,
                    deviceType: device.type,
                    externalInstanceId: device.externalInstanceId,
                    precedingDeviceIds: undefined,
                    parameterIds: device.parameterIds,
                });
                if (!added) {
                    throw new RuntimeGraphMutationRejected(
                        `Compiled device-chain replacement could not add ${device.id}`,
                        delta
                    );
                }
                changed = true;
            }
            return changed;
        } catch (error) {
            // Once an old slot has been disposed or a new slot published, a
            // restoration would need fresh host/worklet resources. Report
            // that truthfully instead of claiming the CRDT commit was undone.
            if (changed) {
                throw new RuntimeGraphMutationFailure(
                    Object.freeze({
                        application: 'needs-reconcile',
                        reason: `Device-chain replacement on track ${this._host.trackId} partially changed the live graph`,
                    }),
                    error
                );
            }
            throw error;
        }
    }

    private reorderDeviceChain(
        delta: RuntimeGraphDeviceChainDelta,
        persistentAfterDevices: readonly RuntimeGraphDeltaDevice[]
    ): boolean {
        const currentNodes = [...this._host.strip.deviceNodes];
        const nodesById = new Map(currentNodes.map((device) => [device.deviceId, device]));
        const orderedNodes: BuiltinDeviceNode[] = [];
        for (const device of persistentAfterDevices) {
            const liveDevice = nodesById.get(device.id);
            if (!liveDevice) {
                throw new RuntimeGraphMutationRejected('Compiled device reorder has no live device', delta);
            }
            orderedNodes.push(liveDevice);
        }
        this._host.strip.deviceNodes = orderedNodes;
        try {
            this._host.rebuildChain();
        } catch (error) {
            this._host.strip.deviceNodes = currentNodes;
            try {
                this._host.rebuildChain();
            } catch (rollbackError) {
                throw new RuntimeGraphMutationFailure(
                    Object.freeze({
                        application: 'needs-reconcile',
                        reason: `Device-chain reorder on track ${this._host.trackId} changed before graph restoration failed`,
                    }),
                    error,
                    rollbackError
                );
            }
            throw new RuntimeGraphMutationRejected(
                `Device-chain reorder on track ${this._host.trackId} was restored after a live graph failure`,
                error
            );
        }
        return true;
    }

    public updateBypass(deviceId: string, bypassed: boolean): boolean {
        const dn = this._host.strip.deviceNodes.find((device) => device.deviceId === deviceId);
        if (!dn) {
            return false;
        }
        const changed = dn.bypassed !== bypassed;
        this._host.loads.recordPendingBypassIfPending({ deviceId, device: dn, bypassed });
        dn.controller?.setBypass?.(bypassed);
        // WASM instruments (Fermenter / Grand Boule / Levain) keep their worklet
        // running on bypass — their setBypass only flips a JS flag that gates new
        // noteOn, so any voices already held keep sounding. Releasing all voices
        // when entering bypass stops the held audio at its source.
        if (bypassed && dn.controller?.allNotesOff) {
            dn.controller.allNotesOff();
        }
        // Drive the device in/out of the signal chain like an effect bypass: a
        // bypassed generator is skipped by rebuildChain (its output is no longer
        // summed into the strip), so even a synth whose controller cannot release
        // voices is removed from the audible path. Idempotent for effects whose
        // own setBypass already set dn.bypassed + scheduled a rebuild.
        if (changed) {
            dn.bypassed = bypassed;
            this._host.scheduleRebuildChain();
        }
        return changed;
    }

    /** Coalesce concurrent rebuild requests into a single microtask (§88.3). */
    public scheduleRebuildChain(): void {
        if (this._host.isDisposed() || this._rebuildScheduled) {
            return;
        }
        this._rebuildScheduled = true;
        queueMicrotask(() => {
            this._rebuildScheduled = false;
            if (this._host.isDisposed()) {
                return;
            }
            try {
                this._host.rebuildChain();
                this._host.loads.markPendingGraphReadinessReady();
            } catch (error) {
                this._host.loads.failPendingGraphReadiness();
                try {
                    this._host.rebuildChain();
                } catch (rollbackError) {
                    logger.warn(`[WebAudioEngine] Device graph rollback failed: ${String(rollbackError)}`);
                }
                logger.warn(`[WebAudioEngine] Device graph rebuild failed: ${String(error)}`);
            } finally {
                this._host.loads.clearPendingGraphReadiness();
            }
        });
    }

    public retireForDispose(): void {
        this._rebuildScheduled = false;
    }

    public deviceDisposeEffects(devices: readonly BuiltinDeviceNode[]): Array<() => void> {
        return devices.flatMap((device) => [
            () => {
                if (device.controller?.destroy) {
                    device.controller.destroy();
                } else if (device.dispose) {
                    device.dispose();
                }
            },
            () => this.disconnectDeviceNode(device),
        ]);
    }

    public leavingProjectAnnouncementEffects(devices: readonly BuiltinDeviceNode[]): Array<() => void> {
        return devices.map((device) => () => this.announceDeviceLeftProject(device));
    }

    public disconnectRetiredDeviceNode(device: BuiltinDeviceNode): void {
        this.disconnectDeviceNode(device);
    }

    private disconnectDeviceNode(device: BuiltinDeviceNode): void {
        for (const node of device.nodes) {
            try {
                node.disconnect();
            } catch (error) {
                void error;
                // A node may already be detached when a pending load resolves late.
            }
        }
    }

    public destroyRejectedDeviceNode(device: BuiltinDeviceNode): void {
        if (device.dispose) {
            device.dispose();
        } else if (device.controller) {
            device.controller.destroy?.();
        }
        this.disconnectDeviceNode(device);
    }

    public destroyPublishedDeviceNode(device: BuiltinDeviceNode): void {
        if (device.controller?.destroy) {
            device.controller.destroy();
        } else if (device.dispose) {
            device.dispose();
        }
        this.disconnectDeviceNode(device);
    }
}
