import { logger } from '#/infra/logger/appLogger';

import { type BuiltinDeviceNode } from '../../models/AudioEngineState';
import { type OfflineDeviceNode } from '../../models/OfflineDeviceNode';
import { getAudioDeviceRuntimeSink } from '../audioDeviceRuntimeSink';
import { attachFaustMeterBridge, detachFaustMeterBridge } from '../faustMeterReadings';
import { isFermenterDevice, createFermenterNode, type FermenterNodeResult } from '../FermenterNode';
import { isGrandBouleDevice, createGrandBouleNode, type GrandBouleNodeResult } from '../GrandBouleNode';
import { isToasterDevice, createToasterNode, type ToasterNodeResult } from '../ToasterNode';
import { type WasmDeviceDescriptor, loadingBypassNode, noteSourceRuntime } from '../wasmDeviceDescriptorSupport';

import {
    type FermenterLoadState,
    type FermenterPublishContext,
    type GrandBouleLoadState,
    type GrandBoulePublishContext,
    type ToasterLoadState,
    type ToasterPublishContext,
    publishFermenterResult,
    publishGrandBouleResult,
    publishToasterResult,
} from './descriptorLoadPhases';

type FaustPendingParam = { kind: 'param'; name: string; value: number; time?: number };
type FaustPendingKey = {
    kind: 'keyOn' | 'keyOff';
    channel: number;
    pitch: number;
    velocity: number;
    time?: number;
};
type FaustPendingEvent = FaustPendingParam | FaustPendingKey;
type FaustControls = NonNullable<OfflineDeviceNode['wamControls']>;

function replayFaustPendingEvents(pending: readonly FaustPendingEvent[], controls: FaustControls): void {
    for (const event of pending) {
        if (event.kind === 'param') {
            if (event.time !== undefined) {
                controls.scheduleParam(event.name, event.value, event.time);
            } else {
                controls.setParam(event.name, event.value);
            }
        } else if (event.kind === 'keyOn') {
            controls.keyOn?.(event.channel, event.pitch, event.velocity, event.time);
        } else {
            controls.keyOff?.(event.channel, event.pitch, event.velocity, event.time);
        }
    }
}

export const faustDescriptor: WasmDeviceDescriptor = {
    requiresContent: false,
    matches: (deviceType, isFaustModule) => isFaustModule(deviceType),
    runtime: {
        source: 'AudioEngine.wasmDeviceRegistry',
        ports: { availability: 'runtime-dependent' },
        notes: { availability: 'runtime-dependent' },
        latency: { kind: 'runtime-dependent' },
    },
    create({ context, collaborators, deviceId, deviceType, isCurrent, signal, onLoaded }) {
        const pending: FaustPendingEvent[] = [];
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        placeholder.controller = {
            setParam: (name, value) => pending.push({ kind: 'param', name, value }),
            scheduleParam: (name, value, time) => pending.push({ kind: 'param', name, value, time }),
            keyOn: (channel, pitch, velocity, time) => pending.push({ kind: 'keyOn', channel, pitch, velocity, time }),
            keyOff: (channel, pitch, velocity, time) =>
                pending.push({ kind: 'keyOff', channel, pitch, velocity, time }),
            destroy: () => {},
        };
        const loadPromise = collaborators
            .createFaustDeviceNode(context, deviceType)
            .then((result) => {
                if (!result) {
                    return;
                }
                const controls = result.wamControls;
                if (!controls) {
                    return;
                }
                if (signal?.aborted || isCurrent?.() === false) {
                    controls.destroy?.();
                    return;
                }
                // A Faust module's delay line is compiled into its source, so
                // its latency is a constant of the module and is reported once,
                // here, before any parameter lands. Without this the Brick-Wall
                // Limiter's look-ahead delay was unreported and its track slid
                // against every other one; see `getFaustModuleLatencyMs`.
                collaborators.reportLatency(deviceId, collaborators.getFaustModuleLatencyMs(deviceType));
                replayFaustPendingEvents(pending, controls);
                const accepted = onLoaded({
                    deviceId,
                    type: deviceType,
                    nodes: result.nodes,
                    inputNode: result.inputNode,
                    outputNode: result.outputNode,
                    controller: {
                        setParam: controls.setParam,
                        scheduleParam: controls.scheduleParam,
                        keyOn: controls.keyOn,
                        keyOff: controls.keyOff,
                        // A Faust instrument voices through its `gate` param
                        // (see `useCases/faustScheduler/scheduleFaustNote.ts`),
                        // so closing the gate is its all-notes-off. Without it
                        // a Faust instrument was the one device kind the stop /
                        // panic sweep could not silence (audit MD-6).
                        allNotesOff: () => controls.setParam('gate', 0),
                        destroy: () => {
                            controls.destroy?.();
                            collaborators.clearReportedLatency(deviceId);
                            detachFaustMeterBridge(deviceId, result.nodes[0]);
                        },
                    },
                });
                if (accepted === false) {
                    collaborators.clearReportedLatency(deviceId);
                    return;
                }
                // A Faust device's bargraphs (the LUFS Meter's momentary and
                // short_term) are readings, not controls: they never become
                // AudioParams, so the only way they reach this side is the
                // vendor node's out-param dispatch. Wiring it after acceptance
                // means a rejected load leaves no handler posting into the
                // readings map under a device id that never went live.
                attachFaustMeterBridge(deviceId, result.nodes[0]);
                getAudioDeviceRuntimeSink().emitDeviceLoaded({ deviceId, deviceType });
                return;
            })
            .catch((error) => {
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${String(error)}`);
                return;
            });
        return { placeholder, loadPromise };
    },
};

function createFermenterLoadingControls(
    state: FermenterLoadState
): NonNullable<BuiltinDeviceNode['fermenterControls']> {
    return {
        ready: false,
        noteOn: () => {},
        noteOff: () => {},
        noteExpression: () => {},
        allNotesOff: () => {},
        setParam: (name, value) => {
            state.pendingParams.push([name, value]);
        },
        setPatch: (patch) => {
            state.pendingPatch = patch;
        },
        setBypass: () => {},
        destroy: () => {},
    };
}

export const fermenterDescriptor: WasmDeviceDescriptor = {
    requiresContent: false,
    matches: isFermenterDevice,
    runtime: noteSourceRuntime(),
    create({
        context,
        deviceId,
        deviceType,
        signal,
        onLoaded,
        onRuntimeFailure: replaceRuntimeFailure,
        onRuntimeRecovery: requestRuntimeRecovery,
    }) {
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        const state: FermenterLoadState = {
            pendingParams: [],
            pendingPatch: null,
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
            if (publishedNode.fermenterControls) {
                publishedNode.fermenterControls.ready = false;
            }
            state.pendingParams.length = 0;
            state.pendingPatch = null;
            if (placeholder.fermenterControls) {
                placeholder.fermenterControls.setParam = () => {};
                placeholder.fermenterControls.setPatch = () => {};
            }
            const replaced = replaceRuntimeFailure?.(publishedNode, placeholder) === true;
            try {
                publishedNode.dispose?.();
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
        placeholder.fermenterControls = createFermenterLoadingControls(state);
        const publishContext: FermenterPublishContext = {
            state,
            deviceId,
            deviceType,
            signal,
            onLoaded,
            applyRuntimeFailure,
        };
        const loadPromise = createFermenterNode(context, undefined, onRuntimeFailure, signal)
            .then((result: FermenterNodeResult) => publishFermenterResult(result, publishContext))
            .catch((error) => {
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${String(error)}`);
                return;
            });
        return { placeholder, loadPromise };
    },
};

function createToasterLoadingControls(state: ToasterLoadState): NonNullable<BuiltinDeviceNode['toasterControls']> {
    return {
        ready: false,
        noteOn: () => {},
        noteOff: () => {},
        scheduleHit: () => {},
        cancelScheduled: () => {},
        allNotesOff: () => {},
        setFillActive: () => {},
        setParam: (name, value) => {
            state.pendingParams.push([name, value]);
        },
        setPadParam: () => {},
        setPadDryRouted: () => {},
        setBypass: () => {},
        destroy: () => {},
    };
}

export const toasterDescriptor: WasmDeviceDescriptor = {
    requiresContent: false,
    matches: isToasterDevice,
    runtime: noteSourceRuntime(17),
    create({
        context,
        deviceId,
        deviceType,
        signal,
        onLoaded,
        onRuntimeFailure: replaceRuntimeFailure,
        onRuntimeRecovery: requestRuntimeRecovery,
    }) {
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        const state: ToasterLoadState = {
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
            if (publishedNode.toasterControls) {
                publishedNode.toasterControls.ready = false;
            }
            state.pendingParams.length = 0;
            if (placeholder.toasterControls) {
                placeholder.toasterControls.setParam = () => {};
            }
            const replaced = replaceRuntimeFailure?.(publishedNode, placeholder) === true;
            try {
                publishedResult.destroy();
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
        placeholder.toasterControls = createToasterLoadingControls(state);
        const publishContext: ToasterPublishContext = {
            state,
            deviceId,
            deviceType,
            signal,
            onLoaded,
            applyRuntimeFailure,
        };
        const loadPromise = createToasterNode(context, undefined, onRuntimeFailure, signal)
            .then((result: ToasterNodeResult) => publishToasterResult(result, publishContext))
            .catch((error) => {
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${String(error)}`);
                return;
            });
        return { placeholder, loadPromise };
    },
};

export const grandBouleDescriptor: WasmDeviceDescriptor = {
    requiresContent: false,
    matches: isGrandBouleDevice,
    runtime: noteSourceRuntime(),
    create({ context, deviceId, deviceType, signal, onLoaded, onRuntimeFailure: replaceRuntimeFailure }) {
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        const state: GrandBouleLoadState = {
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
            if (publishedNode.grandBouleControls) {
                publishedNode.grandBouleControls.ready = false;
            }
            publishedNode.workerInstances = 0;
            state.pendingParams.length = 0;
            if (placeholder.grandBouleControls) {
                placeholder.grandBouleControls.setParam = () => {};
            }
            // The failed stand-in stays in the chain, so the device has not left
            // the project and its failure announces no removal.
            replaceRuntimeFailure?.(publishedNode, placeholder);
            publishedNode.controller?.destroy?.();
        };
        const onRuntimeFailure = (message: string): void => {
            if (state.runtimeFailureMessage !== null) {
                return;
            }
            state.runtimeFailureMessage = message;
            logger.warn(`[WebAudioEngine] ${deviceType} runtime failure: ${message}`);
            applyRuntimeFailure();
        };
        placeholder.grandBouleControls = {
            ready: false,
            startPreviewNote: () => undefined,
            noteOn: () => {},
            noteOff: () => {},
            noteExpression: () => {},
            setParam: (name, value, sampleFrame) => {
                state.pendingParams.push([name, value, sampleFrame]);
            },
            setSustain: () => {},
            setUnaCorda: () => {},
            setSostenuto: () => {},
            noteOnMidi2: () => {},
            setTemperament: () => {},
            allNotesOff: () => {},
            setBypass: () => {},
            destroy: () => {},
        };
        const publishContext: GrandBoulePublishContext = {
            state,
            deviceId,
            deviceType,
            signal,
            onLoaded,
            applyRuntimeFailure,
        };
        const loadPromise = createGrandBouleNode(context, undefined, onRuntimeFailure, signal)
            .then((result: GrandBouleNodeResult) => publishGrandBouleResult(result, publishContext))
            .catch((error) => {
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${String(error)}`);
                return;
            });
        return { placeholder, loadPromise };
    },
};
