import { logger } from '#/infra/logger/appLogger';

import { type BuiltinDeviceNode } from '../../models/AudioEngineState';

import { getAudioDeviceRuntimeSink } from '../audioDeviceRuntimeSink';
import { isCrustDevice, createCrustNode, type CrustNodeResult } from '../CrustNode';
import { isGlutenDevice, createGlutenNode, type GlutenNodeResult } from '../GlutenNode';
import { isGrinderDevice, createGrinderNode, type GrinderNodeResult } from '../GrinderNode';
import { createTransientShaperNode, isTransientShaperDevice } from '../TransientShaperNode';
import {
    effectRuntime,
    type WasmDeviceDescriptor,
    loadingBypassNode,
    waitForDeviceReady,
} from '../wasmDeviceDescriptorSupport';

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
        const pendingParams: Array<[string, number]> = [];
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        let runtimeFailureMessage: string | null = null;
        let publishedNode: BuiltinDeviceNode | null = null;
        let publishedResult: GlutenNodeResult | null = null;
        let runtimeFailureHandled = false;
        const applyRuntimeFailure = (): void => {
            if (
                runtimeFailureHandled ||
                runtimeFailureMessage === null ||
                publishedNode === null ||
                publishedResult === null
            ) {
                return;
            }
            runtimeFailureHandled = true;
            if (publishedNode.controller) {
                publishedNode.controller.ready = false;
            }
            pendingParams.length = 0;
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
            if (runtimeFailureMessage !== null) {
                return;
            }
            runtimeFailureMessage = message;
            logger.warn(`[WebAudioEngine] ${deviceType} runtime failure: ${message}`);
            applyRuntimeFailure();
        };
        placeholder.nativeDspControls = {
            setParam: (name, value) => {
                pendingParams.push([name, value]);
            },
            setBypass: () => {},
        };
        const controlTarget = trackId && parameterIds ? { trackId, deviceId, deviceType, parameterIds } : undefined;
        const loadPromise = createGlutenNode(context, undefined, signal, controlTarget, onRuntimeFailure)
            .then(async (result: GlutenNodeResult) => {
                if ((await waitForDeviceReady({ deviceType, result, signal })) === null) {
                    return;
                }
                if (runtimeFailureMessage !== null) {
                    result.destroy();
                    return;
                }
                for (const [name, value] of pendingParams) {
                    result.setParam(name, value);
                }
                result.onMeterData((data) => {
                    getAudioDeviceRuntimeSink().updateGlutenMeters(deviceId, {
                        grDb: data.grDb,
                        inputDb: data.inputDb,
                        outputDb: data.outputDb,
                        crest: data.crest,
                        phaseCorr: data.phaseCorr,
                        latency: data.latency,
                    });
                    collaborators.reportLatency(deviceId, (data.latency / context.sampleRate) * 1000);
                });
                const loadedNode: BuiltinDeviceNode = {
                    deviceId,
                    type: deviceType,
                    nodes: [result.workletNode],
                    inputNode: result.workletNode,
                    outputNode: result.workletNode,
                    dispose: result.destroy,
                    controller: {
                        ready: true,
                        setParam: result.setParam,
                        setBypass: result.setBypass,
                        destroy: () => {
                            result.destroy();
                            collaborators.clearReportedLatency(deviceId);
                            getAudioDeviceRuntimeSink().deleteGlutenMeters(deviceId);
                        },
                    },
                    nativeDspControls: { setParam: result.setParam, setBypass: result.setBypass },
                };
                const accepted = onLoaded(loadedNode);
                if (accepted === false) {
                    result.destroy();
                    return;
                }
                publishedNode = loadedNode;
                publishedResult = result;
                applyRuntimeFailure();
                return;
            })
            .catch((error) => {
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${error}`);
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
        const pendingParams: Array<[string, number]> = [];
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        let runtimeFailureMessage: string | null = null;
        let publishedNode: BuiltinDeviceNode | null = null;
        let publishedResult: CrustNodeResult | null = null;
        let runtimeFailureHandled = false;
        const applyRuntimeFailure = (): void => {
            if (
                runtimeFailureHandled ||
                runtimeFailureMessage === null ||
                publishedNode === null ||
                publishedResult === null
            ) {
                return;
            }
            runtimeFailureHandled = true;
            if (publishedNode.controller) {
                publishedNode.controller.ready = false;
            }
            pendingParams.length = 0;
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
            if (runtimeFailureMessage !== null) {
                return;
            }
            runtimeFailureMessage = message;
            logger.warn(`[WebAudioEngine] ${deviceType} runtime failure: ${message}`);
            applyRuntimeFailure();
        };
        placeholder.nativeDspControls = {
            setParam: (name, value) => {
                pendingParams.push([name, value]);
            },
            setBypass: () => {},
        };
        const controlTarget = trackId && parameterIds ? { trackId, deviceId, deviceType, parameterIds } : undefined;
        const loadPromise = createCrustNode(context, undefined, signal, controlTarget, onRuntimeFailure)
            .then(async (result: CrustNodeResult) => {
                const readyData = await waitForDeviceReady({ deviceType, result, signal });
                if (!readyData) {
                    return;
                }
                if (isCurrent?.() === false) {
                    result.destroy();
                    return;
                }
                if (runtimeFailureMessage !== null) {
                    result.destroy();
                    return;
                }
                // Crust's look-ahead is latency, and an unreported look-ahead
                // delay slides this device's track against every other one.
                // Report the delay the engine starts with before any parameter
                // lands, then again whenever a parameter moves it.
                const initialLatency = typeof readyData.latency === 'number' ? readyData.latency : 0;
                collaborators.reportLatency(deviceId, (initialLatency / context.sampleRate) * 1000);

                for (const [name, value] of pendingParams) {
                    result.setParam(name, value);
                }
                result.onLatencyChanged((latency) => {
                    collaborators.reportLatency(deviceId, (latency / context.sampleRate) * 1000);
                });
                result.onMeterData((data) => {
                    getAudioDeviceRuntimeSink().updateCrustMeters(deviceId, data);
                });
                const loadedNode: BuiltinDeviceNode = {
                    deviceId,
                    type: deviceType,
                    nodes: [result.workletNode],
                    inputNode: result.workletNode,
                    outputNode: result.workletNode,
                    dispose: result.destroy,
                    controller: {
                        ready: true,
                        setParam: result.setParam,
                        setBypass: result.setBypass,
                        destroy: () => {
                            result.destroy();
                            collaborators.clearReportedLatency(deviceId);
                            getAudioDeviceRuntimeSink().deleteCrustMeters(deviceId);
                        },
                    },
                    nativeDspControls: { setParam: result.setParam, setBypass: result.setBypass },
                };
                const accepted = onLoaded(loadedNode);
                if (accepted === false) {
                    result.destroy();
                    return;
                }
                publishedNode = loadedNode;
                publishedResult = result;
                applyRuntimeFailure();
                return;
            })
            .catch((error) => {
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${error}`);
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
        type PendingParam =
            | Readonly<{ kind: 'immediate'; name: string; value: number }>
            | Readonly<{ kind: 'scheduled'; name: string; value: number; sampleFrame: number }>;
        const pendingParams: PendingParam[] = [];
        const queueParam = (name: string, value: number, sampleFrame?: number): void => {
            if (sampleFrame !== undefined && Number.isSafeInteger(sampleFrame) && sampleFrame >= 0) {
                pendingParams.push(Object.freeze({ kind: 'scheduled', name, value, sampleFrame }));
                return;
            }
            const previous = pendingParams.at(-1);
            if (previous?.kind === 'immediate' && previous.name === name) {
                pendingParams[pendingParams.length - 1] = Object.freeze({ kind: 'immediate', name, value });
                return;
            }
            pendingParams.push(Object.freeze({ kind: 'immediate', name, value }));
        };
        let pendingPatch: Record<string, unknown> | null = null;
        let pendingBypass = false;
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        let runtimeFailureMessage: string | null = null;
        let publishedNode: BuiltinDeviceNode | null = null;
        let runtimeFailureHandled = false;
        const applyRuntimeFailure = (): void => {
            if (runtimeFailureHandled || runtimeFailureMessage === null || publishedNode === null) {
                return;
            }
            runtimeFailureHandled = true;
            if (publishedNode.controller) {
                publishedNode.controller.ready = false;
            }
            pendingParams.length = 0;
            pendingPatch = null;
            pendingBypass = false;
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
            if (runtimeFailureMessage !== null) {
                return;
            }
            runtimeFailureMessage = message;
            logger.warn(`[WebAudioEngine] ${deviceType} runtime failure: ${message}`);
            applyRuntimeFailure();
        };
        placeholder.nativeDspControls = {
            setParam: (name, value) => {
                queueParam(name, value);
            },
            setBypass: (bypassed) => {
                pendingBypass = bypassed;
            },
        };
        placeholder.controller = {
            setParam: (name, value, sampleFrame) => {
                queueParam(name, value, sampleFrame);
            },
            setPatch: (patch) => {
                pendingPatch = patch;
            },
            setBypass: (bypassed) => {
                pendingBypass = bypassed;
            },
            reset: () => {},
        };
        const controlTarget = trackId && parameterIds ? { trackId, deviceId, deviceType, parameterIds } : undefined;
        const loadPromise = createGrinderNode(context, undefined, signal, controlTarget, onRuntimeFailure)
            .then(async (result: GrinderNodeResult) => {
                const readyData = await waitForDeviceReady({ deviceType, result, signal });
                if (!readyData) {
                    return;
                }
                if (runtimeFailureMessage !== null) {
                    result.destroy();
                    return;
                }
                if (isCurrent?.() === false) {
                    result.destroy();
                    return;
                }
                const initialLatency = typeof readyData.latency === 'number' ? readyData.latency : 0;
                collaborators.reportLatency(deviceId, (initialLatency / context.sampleRate) * 1000);

                for (const pending of pendingParams) {
                    if (pending.kind === 'scheduled') {
                        result.setParam(pending.name, pending.value, pending.sampleFrame);
                    } else {
                        result.setParam(pending.name, pending.value);
                    }
                }
                if (pendingPatch) {
                    result.setPatch(pendingPatch);
                }
                result.onLatencyChanged((latency) => {
                    collaborators.reportLatency(deviceId, (latency / context.sampleRate) * 1000);
                });
                result.onMeterData((data) => {
                    forwardGrinderTelemetry(deviceId, data);
                });
                if (pendingBypass) {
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
                publishedNode = loadedNode;
                applyRuntimeFailure();
                if (runtimeFailureHandled) {
                    return;
                }
                getAudioDeviceRuntimeSink().emitDeviceLoaded({ deviceId, deviceType });
                return;
            })
            .catch((error) => {
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${error}`);
                return;
            });
        return { placeholder, loadPromise };
    },
};
