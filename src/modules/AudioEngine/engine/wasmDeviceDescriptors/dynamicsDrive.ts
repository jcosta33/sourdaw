import { logger } from '#/infra/logger/appLogger';

import { type BuiltinDeviceNode } from '../../models/AudioEngineState';
import { getAudioDeviceRuntimeSink } from '../audioDeviceRuntimeSink';
import { isCrustDevice, createCrustNode, type CrustNodeResult } from '../CrustNode';
import { isGlutenDevice, createGlutenNode, type GlutenNodeResult } from '../GlutenNode';
import { isGrinderDevice, createGrinderNode, type GrinderNodeResult } from '../GrinderNode';
import { createTransientShaperNode, isTransientShaperDevice } from '../TransientShaperNode';
import {
    effectRuntime,
    type WasmDeviceCreateDeps,
    type WasmDeviceDescriptor,
    loadingBypassNode,
    waitForDeviceReady,
} from '../wasmDeviceDescriptorSupport';

import {
    type CrustLoadState,
    type CrustPublishContext,
    type GlutenLoadState,
    type GlutenPublishContext,
    publishCrustResult,
    publishGlutenResult,
} from './descriptorLoadPhases';

export const transientShaperDescriptor: WasmDeviceDescriptor = {
    requiresContent: false,
    matches: isTransientShaperDevice,
    runtime: effectRuntime({ kind: 'fixed-samples', samples: 0 }),
    create({
        context,
        deviceId,
        deviceType,
        signal,
        isCurrent,
        onLoaded,
        onRuntimeFailure: replaceFailure,
        onRuntimeRecovery: recover,
    }) {
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        let loaded: BuiltinDeviceNode | null = null;
        let result: Awaited<ReturnType<typeof createTransientShaperNode>> | null = null;
        let failure: string | null = null;
        let failureHandled = false;
        const applyFailure = (): void => {
            if (failureHandled || failure === null || !loaded?.controller) {
                return;
            }
            failureHandled = true;
            loaded.controller.ready = false;
            const replaced = replaceFailure?.(loaded, placeholder) === true;
            result?.destroy();
            if (replaced) {
                recover?.(placeholder);
            }
        };
        const fail = (message: string): void => {
            if (failure !== null) {
                return;
            }
            failure = message;
            applyFailure();
        };
        const loadPromise = createTransientShaperNode(context, signal, fail)
            .then(async (node) => {
                result = node;
                if (
                    !(await waitForDeviceReady({ deviceType, result: node, signal })) ||
                    isCurrent?.() === false ||
                    failure !== null
                ) {
                    node.destroy();
                    return;
                }
                const candidate: BuiltinDeviceNode = {
                    deviceId,
                    type: deviceType,
                    nodes: [node.workletNode],
                    inputNode: node.workletNode,
                    outputNode: node.workletNode,
                    dispose: node.destroy,
                    controller: {
                        ready: true,
                        setParam: node.setParam,
                        setBypass: node.setBypass,
                        destroy: node.destroy,
                    },
                    nativeDspControls: { setParam: node.setParam, setBypass: node.setBypass },
                };
                if (onLoaded(candidate) === false) {
                    node.destroy();
                    return;
                }
                loaded = candidate;
                applyFailure();
                if (failureHandled) {
                    return;
                }
                getAudioDeviceRuntimeSink().emitDeviceLoaded({ deviceId, deviceType });
                return;
            })
            .catch((error) => {
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${String(error)}`);
            });
        return { placeholder, loadPromise };
    },
};

export const glutenDescriptor: WasmDeviceDescriptor = {
    requiresContent: false,
    matches: isGlutenDevice,
    runtime: {
        source: 'AudioEngine.wasmDeviceRegistry',
        ports: {
            inputs: 2,
            outputs: 1,
            channelsPerPort: 2,
            externalInputs: 1,
            sidechainRouting: 'unavailable',
        },
        notes: { availability: 'unavailable' },
        latency: { kind: 'reported-dynamically' },
    },
    create({
        context,
        collaborators,
        trackId,
        deviceId,
        deviceType,
        parameterIds,
        signal,
        onLoaded,
        onRuntimeFailure: replaceRuntimeFailure,
    }) {
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        const state: GlutenLoadState = {
            pendingParams: [],
            runtimeFailureMessage: null,
            publishedNode: null,
            publishedResult: null,
            runtimeFailureHandled: false,
        };
        const applyRuntimeFailure = (): void => {
            const publishedNode = state.publishedNode;
            const publishedResult = state.publishedResult;
            if (
                state.runtimeFailureHandled ||
                state.runtimeFailureMessage === null ||
                publishedNode === null ||
                publishedResult === null
            ) {
                return;
            }
            state.runtimeFailureHandled = true;
            if (publishedNode.controller) {
                publishedNode.controller.ready = false;
            }
            state.pendingParams.length = 0;
            placeholder.nativeDspControls = { setParam: () => {}, setBypass: () => {} };
            replaceRuntimeFailure?.(publishedNode, placeholder);
            try {
                publishedResult.destroy();
            } catch (error) {
                logger.warn(`[WebAudioEngine] ${deviceType} runtime cleanup failed: ${String(error)}`);
            }
            collaborators.clearReportedLatency(deviceId);
            getAudioDeviceRuntimeSink().deleteGlutenMeters(deviceId);
        };
        const onRuntimeFailure = (message: string): void => {
            if (state.runtimeFailureMessage !== null) {
                return;
            }
            state.runtimeFailureMessage = message;
            logger.warn(`[WebAudioEngine] ${deviceType} runtime failure: ${message}`);
            applyRuntimeFailure();
        };
        placeholder.nativeDspControls = {
            setParam: (name, value) => {
                state.pendingParams.push([name, value]);
            },
            setBypass: () => {},
        };
        const controlTarget = trackId && parameterIds ? { trackId, deviceId, deviceType, parameterIds } : undefined;
        const publishContext: GlutenPublishContext = {
            state,
            audioContext: context,
            collaborators,
            deviceId,
            deviceType,
            signal,
            onLoaded,
            applyRuntimeFailure,
        };
        const loadPromise = createGlutenNode(context, undefined, signal, controlTarget, onRuntimeFailure)
            .then((result: GlutenNodeResult) => publishGlutenResult(result, publishContext))
            .catch((error) => {
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${String(error)}`);
                return;
            });
        return { placeholder, loadPromise };
    },
};

export const crustDescriptor: WasmDeviceDescriptor = {
    requiresContent: false,
    matches: isCrustDevice,
    runtime: effectRuntime({ kind: 'reported-dynamically' }),
    create({
        context,
        collaborators,
        trackId,
        deviceId,
        deviceType,
        parameterIds,
        isCurrent,
        signal,
        onLoaded,
        onRuntimeFailure: replaceRuntimeFailure,
    }) {
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        const state: CrustLoadState = {
            pendingParams: [],
            runtimeFailureMessage: null,
            publishedNode: null,
            publishedResult: null,
            runtimeFailureHandled: false,
        };
        const applyRuntimeFailure = (): void => {
            const publishedNode = state.publishedNode;
            const publishedResult = state.publishedResult;
            if (
                state.runtimeFailureHandled ||
                state.runtimeFailureMessage === null ||
                publishedNode === null ||
                publishedResult === null
            ) {
                return;
            }
            state.runtimeFailureHandled = true;
            if (publishedNode.controller) {
                publishedNode.controller.ready = false;
            }
            state.pendingParams.length = 0;
            placeholder.nativeDspControls = { setParam: () => {}, setBypass: () => {} };
            replaceRuntimeFailure?.(publishedNode, placeholder);
            try {
                publishedResult.destroy();
            } catch (error) {
                logger.warn(`[WebAudioEngine] ${deviceType} runtime cleanup failed: ${String(error)}`);
            }
            collaborators.clearReportedLatency(deviceId);
            getAudioDeviceRuntimeSink().deleteCrustMeters(deviceId);
        };
        const onRuntimeFailure = (message: string): void => {
            if (state.runtimeFailureMessage !== null) {
                return;
            }
            state.runtimeFailureMessage = message;
            logger.warn(`[WebAudioEngine] ${deviceType} runtime failure: ${message}`);
            applyRuntimeFailure();
        };
        placeholder.nativeDspControls = {
            setParam: (name, value) => {
                state.pendingParams.push([name, value]);
            },
            setBypass: () => {},
        };
        const controlTarget = trackId && parameterIds ? { trackId, deviceId, deviceType, parameterIds } : undefined;
        const publishContext: CrustPublishContext = {
            state,
            audioContext: context,
            collaborators,
            deviceId,
            deviceType,
            signal,
            isCurrent,
            onLoaded,
            applyRuntimeFailure,
        };
        const loadPromise = createCrustNode(context, undefined, signal, controlTarget, onRuntimeFailure)
            .then((result: CrustNodeResult) => publishCrustResult(result, publishContext))
            .catch((error) => {
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${String(error)}`);
                return;
            });
        return { placeholder, loadPromise };
    },
};

function forwardGrinderTelemetry(
    deviceId: string,
    data: Parameters<Parameters<GrinderNodeResult['onMeterData']>[0]>[0]
): void {
    getAudioDeviceRuntimeSink().updateGrinderTelemetry(deviceId, {
        inputDb: data.inputDb,
        preampDb: data.preampDb,
        powerAmpDb: data.powerAmpDb,
        outputDb: data.outputDb,
        gateOpen: data.gateOpen,
        gateEnvelopeDb: data.gateEnvelopeDb,
        sagVoltage: data.sagVoltage,
        latency: data.latency,
        neuralCpuPercent: data.neuralCpuPercent,
        neuralWarmupProgress: data.neuralWarmupProgress,
    });
}

type GrinderPendingParam =
    | Readonly<{ kind: 'immediate'; name: string; value: number }>
    | Readonly<{ kind: 'scheduled'; name: string; value: number; sampleFrame: number }>;

type GrinderLoadState = {
    pendingParams: GrinderPendingParam[];
    pendingPatch: Record<string, unknown> | null;
    pendingBypass: boolean;
    runtimeFailureMessage: string | null;
    publishedNode: BuiltinDeviceNode | null;
    runtimeFailureHandled: boolean;
};

type GrinderPublishContext = {
    state: GrinderLoadState;
    audioContext: AudioContext;
    collaborators: WasmDeviceCreateDeps['collaborators'];
    deviceId: string;
    deviceType: string;
    signal: AbortSignal | undefined;
    isCurrent: (() => boolean) | undefined;
    onLoaded: WasmDeviceCreateDeps['onLoaded'];
    applyRuntimeFailure: () => void;
};

function queueGrinderParam(state: GrinderLoadState, name: string, value: number, sampleFrame?: number): void {
    if (sampleFrame !== undefined && Number.isSafeInteger(sampleFrame) && sampleFrame >= 0) {
        state.pendingParams.push(Object.freeze({ kind: 'scheduled', name, value, sampleFrame }));
        return;
    }
    const previous = state.pendingParams.at(-1);
    if (previous?.kind === 'immediate' && previous.name === name) {
        state.pendingParams[state.pendingParams.length - 1] = Object.freeze({ kind: 'immediate', name, value });
        return;
    }
    state.pendingParams.push(Object.freeze({ kind: 'immediate', name, value }));
}

function createGrinderLoadingNativeControls(
    state: GrinderLoadState
): NonNullable<BuiltinDeviceNode['nativeDspControls']> {
    return {
        setParam: (name, value) => {
            queueGrinderParam(state, name, value);
        },
        setBypass: (bypassed) => {
            state.pendingBypass = bypassed;
        },
    };
}

function createGrinderLoadingController(state: GrinderLoadState): NonNullable<BuiltinDeviceNode['controller']> {
    return {
        setParam: (name, value, sampleFrame) => {
            queueGrinderParam(state, name, value, sampleFrame);
        },
        setPatch: (patch) => {
            state.pendingPatch = patch;
        },
        setBypass: (bypassed) => {
            state.pendingBypass = bypassed;
        },
        reset: () => {},
    };
}

async function publishGrinderResult(result: GrinderNodeResult, publishContext: GrinderPublishContext): Promise<void> {
    const { state, audioContext, collaborators, deviceId, deviceType, signal, isCurrent, onLoaded } = publishContext;
    const readyData = await waitForDeviceReady({ deviceType, result, signal });
    if (!readyData) {
        return;
    }
    if (state.runtimeFailureMessage !== null) {
        result.destroy();
        return;
    }
    if (isCurrent?.() === false) {
        result.destroy();
        return;
    }
    const initialLatency = typeof readyData.latency === 'number' ? readyData.latency : 0;
    collaborators.reportLatency(deviceId, (initialLatency / audioContext.sampleRate) * 1000);

    for (const pending of state.pendingParams) {
        if (pending.kind === 'scheduled') {
            result.setParam(pending.name, pending.value, pending.sampleFrame);
        } else {
            result.setParam(pending.name, pending.value);
        }
    }
    if (state.pendingPatch) {
        result.setPatch(state.pendingPatch);
    }
    result.onLatencyChanged((latency) => {
        collaborators.reportLatency(deviceId, (latency / audioContext.sampleRate) * 1000);
    });
    result.onMeterData((data) => {
        forwardGrinderTelemetry(deviceId, data);
    });
    if (state.pendingBypass) {
        result.setBypass(true);
    }
    const loadedNode: BuiltinDeviceNode = {
        deviceId,
        type: deviceType,
        nodes: [result.workletNode],
        inputNode: result.workletNode,
        outputNode: result.workletNode,
        dispose: result.destroy,
        controller: {
            setParam: result.setParam,
            setPatch: result.setPatch,
            applyGrinderPreset: result.applyPreset,
            setBypass: result.setBypass,
            reset: result.reset,
            destroy: () => {
                try {
                    result.destroy();
                } finally {
                    collaborators.clearReportedLatency(deviceId);
                }
            },
        },
        nativeDspControls: { setParam: result.setParam, setBypass: result.setBypass },
    };
    const accepted = onLoaded(loadedNode);
    if (accepted === false) {
        result.destroy();
        return;
    }
    state.publishedNode = loadedNode;
    publishContext.applyRuntimeFailure();
    if (state.runtimeFailureHandled) {
        return;
    }
    getAudioDeviceRuntimeSink().emitDeviceLoaded({ deviceId, deviceType });
    return;
}

export const grinderDescriptor: WasmDeviceDescriptor = {
    requiresContent: false,
    matches: isGrinderDevice,
    runtime: effectRuntime({ kind: 'reported-dynamically' }),
    create({
        context,
        collaborators,
        trackId,
        deviceId,
        deviceType,
        parameterIds,
        isCurrent,
        signal,
        onLoaded,
        onRuntimeFailure: replaceRuntimeFailure,
        onRuntimeRecovery: requestRuntimeRecovery,
    }) {
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        const state: GrinderLoadState = {
            pendingParams: [],
            pendingPatch: null,
            pendingBypass: false,
            runtimeFailureMessage: null,
            publishedNode: null,
            runtimeFailureHandled: false,
        };
        const applyRuntimeFailure = (): void => {
            const publishedNode = state.publishedNode;
            if (state.runtimeFailureHandled || state.runtimeFailureMessage === null || publishedNode === null) {
                return;
            }
            state.runtimeFailureHandled = true;
            if (publishedNode.controller) {
                publishedNode.controller.ready = false;
            }
            state.pendingParams.length = 0;
            state.pendingPatch = null;
            state.pendingBypass = false;
            const replaced = replaceRuntimeFailure?.(publishedNode, placeholder) === true;
            try {
                publishedNode.controller?.destroy?.();
            } catch (error) {
                logger.warn(`[WebAudioEngine] ${deviceType} runtime cleanup failed: ${String(error)}`);
            }
            if (replaced) {
                requestRuntimeRecovery?.(placeholder);
            }
        };
        const onRuntimeFailure = (message: string): void => {
            if (state.runtimeFailureMessage !== null) {
                return;
            }
            state.runtimeFailureMessage = message;
            logger.warn(`[WebAudioEngine] ${deviceType} runtime failure: ${message}`);
            applyRuntimeFailure();
        };
        placeholder.nativeDspControls = createGrinderLoadingNativeControls(state);
        placeholder.controller = createGrinderLoadingController(state);
        const controlTarget = trackId && parameterIds ? { trackId, deviceId, deviceType, parameterIds } : undefined;
        const publishContext: GrinderPublishContext = {
            state,
            audioContext: context,
            collaborators,
            deviceId,
            deviceType,
            signal,
            isCurrent,
            onLoaded,
            applyRuntimeFailure,
        };
        const loadPromise = createGrinderNode(context, undefined, signal, controlTarget, onRuntimeFailure)
            .then((result: GrinderNodeResult) => publishGrinderResult(result, publishContext))
            .catch((error) => {
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${String(error)}`);
                return;
            });
        return { placeholder, loadPromise };
    },
};
