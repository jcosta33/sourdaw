import { logger } from '#/infra/logger/appLogger';

import { SIDECHAIN_COMPRESSOR_WORKLET_OPTIONS } from '../models/BuiltinDeviceRuntime';

import { createHostedPluginControls, type HostedPluginControls } from './hostedPluginControls';
import {
    createPlaceholderController,
    managesPlaceholderController,
    type PendingDeviceLoad,
} from './trackPendingDevicePromotion';

import type { BuiltinDeviceNode } from '../models/AudioEngineState';
import type { EngineDeviceCollaborators } from '../models/EngineDeviceCollaborators';
import type { OfflineDeviceNode } from '../models/OfflineDeviceNode';
import type { DeviceContentLoadOutcome, DeviceReadinessToken } from './deviceReadinessDiagnostics';
import type { WasmDeviceDescriptor } from './wasmDeviceDescriptorSupport';

/**
 * Widest native plugin parameter id. `set_plugin_parameter` takes a `u32`, and
 * the plugin resolves the parameter by that number rather than by position.
 */
const MAX_NATIVE_PLUGIN_PARAMETER_ID = 0xffff_ffff;

/**
 * The native parameter a device-parameter name addresses, or `null` when it
 * addresses none.
 *
 * External plugin parameter names ARE their numeric ids. This used to be
 * `parseInt(name, 10) || 0`, which answered `0` for every name that is not a
 * number — so a builtin-style id, a Faust label, or a legacy lane silently rode
 * the plugin's first parameter instead of being refused. Only an exact
 * unsigned-integer spelling addresses a parameter now: `parseInt` would also
 * accept `'3abc'` and `'3.7'`, both of which name a parameter nobody meant.
 */
/**
 * An external-plugin device with no instance id names no native plugin, so
 * every control it carries has nowhere to send and must not reach IPC at all.
 */
const NO_HOSTED_PLUGIN_CONTROLS: HostedPluginControls = Object.freeze({
    setParam: () => {},
    setBypass: () => {},
    destroy: () => {},
});

function toNativePluginParameterId(name: string): number | null {
    if (!/^\d+$/.test(name)) {
        return null;
    }
    const parameterId = Number(name);
    return parameterId <= MAX_NATIVE_PLUGIN_PARAMETER_ID ? parameterId : null;
}

export type TrackDeviceConstructionHost = Readonly<{
    scheduleRebuildChain: () => void;
    markNodeFailed: (token: DeviceReadinessToken) => void;
    createPendingLoad: (input: {
        parameterIds: readonly string[];
        readinessToken: DeviceReadinessToken;
    }) => PendingDeviceLoad;
    isPendingLoadCurrent: (input: { deviceId: string; pendingLoad: PendingDeviceLoad }) => boolean;
    isPlaceholderControllerCurrent: (input: { deviceId: string; pendingLoad: PendingDeviceLoad }) => boolean;
    completePendingDeviceLoad: (input: {
        deviceId: string;
        pendingLoad: PendingDeviceLoad;
        finalDn: BuiltinDeviceNode;
    }) => boolean;
    settleContentLoad: (input: {
        deviceId: string;
        deviceType: string;
        pendingLoad: PendingDeviceLoad;
        token: DeviceReadinessToken;
        outcome: DeviceContentLoadOutcome;
    }) => void;
    reportContentProgress: (input: {
        deviceId: string;
        pendingLoad: PendingDeviceLoad;
        token: DeviceReadinessToken;
        epoch: number;
        progress: number | { type: 'activity' };
    }) => void;
    failLoadedDevice: (input: {
        deviceId: string;
        failedDn: BuiltinDeviceNode;
        replacementDn: BuiltinDeviceNode;
    }) => boolean;
    scheduleFailedDeviceRecovery: (input: { deviceId: string; replacementDn: BuiltinDeviceNode }) => void;
}>;

export type DeviceConstructionInput = Readonly<{
    context: AudioContext;
    trackId: string;
    deviceId: string;
    deviceType: string;
    externalInstanceId?: string;
    parameterIds: readonly string[];
    readinessToken: DeviceReadinessToken;
    descriptor?: WasmDeviceDescriptor;
    transportSAB?: SharedArrayBuffer;
    collaborators: EngineDeviceCollaborators;
    host: TrackDeviceConstructionHost;
}>;

export type ConstructedDevice =
    | Readonly<{ kind: 'unavailable' }>
    | Readonly<{ kind: 'device'; device: BuiltinDeviceNode }>
    | Readonly<{
          kind: 'pending-device';
          device: BuiltinDeviceNode;
          pendingLoad: PendingDeviceLoad;
          loadPromise: Promise<unknown>;
      }>;

export function constructDevice(input: DeviceConstructionInput): ConstructedDevice {
    if (input.deviceType === 'builtin-sidechain-compressor') {
        return { kind: 'device', device: buildSidechainCompressorDevice(input) };
    }
    if (input.deviceType === 'external-plugin') {
        return { kind: 'device', device: buildExternalPluginDevice(input) };
    }
    const factoryNode = createFactoryNode(input);
    if (factoryNode) {
        return { kind: 'device', device: buildFactoryDevice(input, factoryNode) };
    }
    if (!input.descriptor) {
        return { kind: 'unavailable' };
    }
    return buildDescriptorDevice(input, input.descriptor);
}

function createFactoryNode(input: DeviceConstructionInput): OfflineDeviceNode | null {
    let factoryNode: OfflineDeviceNode | null;
    try {
        factoryNode = input.collaborators.createBuiltinDeviceNode({
            context: input.context,
            deviceType: input.deviceType,
        });
    } catch (error) {
        failConstruction(input, error);
    }
    return factoryNode;
}

function failConstruction(input: DeviceConstructionInput, error: unknown): never {
    input.host.markNodeFailed(input.readinessToken);
    throw error;
}

function buildSidechainCompressorDevice(input: DeviceConstructionInput): BuiltinDeviceNode {
    let workletNode: AudioWorkletNode;
    try {
        workletNode = new AudioWorkletNode(
            input.context,
            'sidechain-compressor-processor',
            SIDECHAIN_COMPRESSOR_WORKLET_OPTIONS
        );
    } catch (error) {
        failConstruction(input, error);
    }
    const device: BuiltinDeviceNode = {
        deviceId: input.deviceId,
        type: input.deviceType,
        nodes: [workletNode],
        inputNode: workletNode,
        outputNode: workletNode,
    };
    device.controller = {
        setParam: (name: string, value: number) => {
            const param = workletNode.parameters.get(name.replace('sc-comp-', ''));
            if (param) {
                if (name === 'sc-comp-attack' || name === 'sc-comp-release') {
                    param.setTargetAtTime(value / 1000, input.context.currentTime, 0.01);
                } else {
                    param.setTargetAtTime(value, input.context.currentTime, 0.01);
                }
            }
        },
        setBypass: (bypassed: boolean) => {
            device.bypassed = bypassed;
            input.host.scheduleRebuildChain();
        },
        destroy: () => {},
    };
    return device;
}

function buildExternalPluginDevice(input: DeviceConstructionInput): BuiltinDeviceNode {
    // The native engine hosts and sounds this plugin; Web Audio keeps
    // only a pass-through in its place, so the device occupies its slot
    // in the chain without moving any audio across the process
    // boundary. Nothing is loaded, so the device is ready the moment it
    // is added, exactly like a builtin. Parameters and bypass still have
    // to reach the instance, and that is all the controls below do.
    let passThrough: GainNode;
    try {
        passThrough = input.context.createGain();
    } catch (error) {
        failConstruction(input, error);
    }
    let hostedControls: HostedPluginControls;
    if (input.externalInstanceId) {
        hostedControls = createHostedPluginControls(input.externalInstanceId, input.collaborators);
    } else {
        hostedControls = NO_HOSTED_PLUGIN_CONTROLS;
    }
    // One report per name: a refused write arrives from the scheduler's
    // tick grid, so logging every occurrence would bury the session log
    // under one repeated fault.
    const reportedParameterNames = new Set<string>();
    const controls = {
        setParam: (name: string, value: number) => {
            const parameterId = toNativePluginParameterId(name);
            if (parameterId === null) {
                if (!reportedParameterNames.has(name)) {
                    reportedParameterNames.add(name);
                    logger.warn(
                        `[WebAudioEngine] Native plugin parameter "${name}" on device ${input.deviceId} is not a parameter id; the write was refused`
                    );
                }
                return;
            }
            hostedControls.setParam(parameterId, value);
        },
        setBypass: hostedControls.setBypass,
        destroy: hostedControls.destroy,
    };
    return {
        deviceId: input.deviceId,
        type: input.deviceType,
        nodes: [passThrough],
        inputNode: passThrough,
        outputNode: passThrough,
        nativeDspControls: controls,
        controller: controls,
        dispose: hostedControls.destroy,
    };
}

function buildFactoryDevice(input: DeviceConstructionInput, factoryNode: OfflineDeviceNode): BuiltinDeviceNode {
    const device: BuiltinDeviceNode = {
        deviceId: input.deviceId,
        type: input.deviceType,
        nodes: factoryNode.nodes,
        inputNode: factoryNode.inputNode,
        outputNode: factoryNode.outputNode,
        lufsMeter: factoryNode.lufsMeter,
        dispose: factoryNode.dispose,
    };
    device.controller = {
        setParam: (name: string, value: number) =>
            input.collaborators.applyParams(factoryNode, device.type, { [name]: value }),
        setBypass: (bypassed: boolean) => {
            device.bypassed = bypassed;
            input.host.scheduleRebuildChain();
        },
        destroy: () => {
            if (factoryNode.dispose) {
                factoryNode.dispose();
            }
        },
    };
    return device;
}

function buildDescriptorDevice(input: DeviceConstructionInput, descriptor: WasmDeviceDescriptor): ConstructedDevice {
    const pendingLoad = input.host.createPendingLoad({
        parameterIds: input.parameterIds,
        readinessToken: input.readinessToken,
    });
    let created: ReturnType<WasmDeviceDescriptor['create']>;
    try {
        created = descriptor.create({
            context: input.context,
            trackId: input.trackId,
            deviceId: input.deviceId,
            deviceType: input.deviceType,
            parameterIds: pendingLoad.parameterIds,
            transportSAB: input.transportSAB,
            collaborators: input.collaborators,
            isCurrent: () => input.host.isPendingLoadCurrent({ deviceId: input.deviceId, pendingLoad }),
            signal: pendingLoad.abortController.signal,
            onLoaded: (finalDn) =>
                input.host.completePendingDeviceLoad({ deviceId: input.deviceId, pendingLoad, finalDn }),
            onContentLoadSettled: (outcome) =>
                input.host.settleContentLoad({
                    deviceId: input.deviceId,
                    deviceType: input.deviceType,
                    pendingLoad,
                    token: input.readinessToken,
                    outcome,
                }),
            onContentProgress: (epoch, progress) =>
                input.host.reportContentProgress({
                    deviceId: input.deviceId,
                    pendingLoad,
                    token: input.readinessToken,
                    epoch,
                    progress,
                }),
            onRuntimeFailure: (failedDn, replacementDn) =>
                input.host.failLoadedDevice({ deviceId: input.deviceId, failedDn, replacementDn }),
            onRuntimeRecovery: (replacementDn) =>
                input.host.scheduleFailedDeviceRecovery({ deviceId: input.deviceId, replacementDn }),
        });
    } catch (error) {
        failConstruction(input, error);
    }
    const { placeholder, loadPromise } = created;
    if (managesPlaceholderController(input.deviceType, placeholder.controller)) {
        placeholder.controller = createPlaceholderController({
            trackId: input.trackId,
            deviceId: input.deviceId,
            pendingLoad,
            controller: placeholder.controller,
            isLoadCurrent: () => input.host.isPlaceholderControllerCurrent({ deviceId: input.deviceId, pendingLoad }),
            captureParameterWriteReceipt: (trackId, id, name) =>
                input.collaborators.captureParameterWriteReceipt(trackId, id, name),
        });
    }
    pendingLoad.placeholder = placeholder;
    return { kind: 'pending-device', device: placeholder, pendingLoad, loadPromise };
}
