import { logger } from '#/infra/logger/appLogger';

import { type BuiltinDeviceNode } from '../../models/AudioEngineState';

import { getAudioDeviceRuntimeSink } from '../audioDeviceRuntimeSink';
import { attachFaustMeterBridge, detachFaustMeterBridge } from '../faustMeterReadings';
import { isFermenterDevice, createFermenterNode, type FermenterNodeResult } from '../FermenterNode';
import { isGrandBouleDevice, createGrandBouleNode, type GrandBouleNodeResult } from '../GrandBouleNode';
import { isToasterDevice, createToasterNode, type ToasterNodeResult } from '../ToasterNode';
import {
    type WasmDeviceDescriptor,
    loadingBypassNode,
    noteSourceRuntime,
    waitForDeviceReady,
} from '../wasmDeviceDescriptorSupport';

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
        type PendingParam = { kind: 'param'; name: string; value: number; time?: number };
        type PendingKey = {
            kind: 'keyOn' | 'keyOff';
            channel: number;
            pitch: number;
            velocity: number;
            time?: number;
        };
        const pending: Array<PendingParam | PendingKey> = [];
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
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${error}`);
                return;
            });
        return { placeholder, loadPromise };
    },
};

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
        const pendingParams: Array<[string, number | number[]]> = [];
        let pendingPatch: Record<string, unknown> | null = null;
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
            if (publishedNode.fermenterControls) {
                publishedNode.fermenterControls.ready = false;
            }
            pendingParams.length = 0;
            pendingPatch = null;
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
            if (runtimeFailureMessage !== null) {
                return;
            }
            runtimeFailureMessage = message;
            logger.warn(`[WebAudioEngine] ${deviceType} runtime failure: ${message}`);
            applyRuntimeFailure();
        };
        placeholder.fermenterControls = {
            ready: false,
            noteOn: () => {},
            noteOff: () => {},
            noteExpression: () => {},
            allNotesOff: () => {},
            setParam: (name, value) => {
                pendingParams.push([name, value]);
            },
            setPatch: (patch) => {
                pendingPatch = patch;
            },
            setBypass: () => {},
            destroy: () => {},
        };
        const loadPromise = createFermenterNode(context, undefined, onRuntimeFailure, signal)
            .then(async (result: FermenterNodeResult) => {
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
                if (pendingPatch) {
                    result.setPatch(pendingPatch);
                }
                let releaseTelemetry = () => {};
                let destroyed = false;
                function isDestroyed(): boolean {
                    return destroyed;
                }
                const destroy = () => {
                    destroyed = true;
                    releaseTelemetry();
                    result.destroy();
                };
                const loadedNode: BuiltinDeviceNode = {
                    deviceId,
                    type: deviceType,
                    nodes: [result.workletNode],
                    inputNode: result.workletNode,
                    outputNode: result.workletNode,
                    dispose: destroy,
                    processorLifecycle: result.processorLifecycle,
                    controller: {
                        ready: true,
                        noteOn: result.noteOn,
                        noteOff: result.noteOff,
                        allNotesOff: result.allNotesOff,
                        setParam: result.setParam,
                        setPatch: result.setPatch,
                        setBypass: result.setBypass,
                        destroy,
                    },
                    fermenterControls: {
                        ready: true,
                        noteOn: result.noteOn,
                        noteOff: result.noteOff,
                        noteExpression: result.noteExpression,
                        allNotesOff: result.allNotesOff,
                        setParam: result.setParam,
                        setPatch: result.setPatch,
                        setBypass: result.setBypass,
                        destroy,
                    },
                };
                const accepted = onLoaded(loadedNode);
                if (accepted === false || isDestroyed()) {
                    return;
                }
                publishedNode = loadedNode;
                const telemetry = getAudioDeviceRuntimeSink().acquireFermenterTelemetry(deviceId);
                releaseTelemetry = telemetry.release;
                if (isDestroyed()) {
                    releaseTelemetry();
                    return;
                }
                result.onTelemetry(telemetry.publish);
                applyRuntimeFailure();
                return;
            })
            .catch((error) => {
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${String(error)}`);
                return;
            });
        return { placeholder, loadPromise };
    },
};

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
        const pendingParams: Array<[string, number]> = [];
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        let runtimeFailureMessage: string | null = null;
        let publishedNode: BuiltinDeviceNode | null = null;
        let publishedResult: ToasterNodeResult | null = null;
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
            if (publishedNode.toasterControls) {
                publishedNode.toasterControls.ready = false;
            }
            pendingParams.length = 0;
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
            if (runtimeFailureMessage !== null) {
                return;
            }
            runtimeFailureMessage = message;
            logger.warn(`[WebAudioEngine] ${deviceType} runtime failure: ${message}`);
            applyRuntimeFailure();
        };
        placeholder.toasterControls = {
            ready: false,
            noteOn: () => {},
            noteOff: () => {},
            scheduleHit: () => {},
            cancelScheduled: () => {},
            allNotesOff: () => {},
            setFillActive: () => {},
            setParam: (name, value) => {
                pendingParams.push([name, value]);
            },
            setPadParam: () => {},
            setPadDryRouted: () => {},
            setBypass: () => {},
            destroy: () => {},
        };
        const loadPromise = createToasterNode(context, undefined, onRuntimeFailure, signal)
            .then(async (result: ToasterNodeResult) => {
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
                const loadedNode: BuiltinDeviceNode = {
                    deviceId,
                    type: deviceType,
                    // Keep the stable output proxy at the graph boundary, while
                    // retaining the worklet for lifecycle sweeps such as the
                    // transport-wide all-notes-off release.
                    nodes: [result.outputNode, result.workletNode],
                    inputNode: result.outputNode,
                    outputNode: result.outputNode,
                    isGenerator: true,
                    processorLifecycle: result.processorLifecycle,
                    dispose: result.destroy,
                    controller: {
                        ready: true,
                        noteOn: result.noteOn,
                        noteOff: result.noteOff,
                        allNotesOff: result.allNotesOff,
                        setParam: result.setParam,
                        setPadParam: result.setPadParam,
                        setBypass: result.setBypass,
                        // Destroying the node announces nothing: the engine also
                        // destroys it for recovery and rollback while the device
                        // stays in the project. The track announces a removal.
                        destroy: result.destroy,
                    },
                    toasterControls: {
                        ready: true,
                        noteOn: result.noteOn,
                        noteOff: result.noteOff,
                        scheduleHit: result.scheduleHit,
                        cancelScheduled: result.cancelScheduled,
                        allNotesOff: result.allNotesOff,
                        setFillActive: result.setFillActive,
                        setParam: result.setParam,
                        setPadParam: result.setPadParam,
                        setPadDryRouted: result.setPadDryRouted,
                        setBypass: result.setBypass,
                        connectPadOutput: result.connectPadOutput,
                        disconnectPadOutput: result.disconnectPadOutput,
                        destroy: result.destroy,
                    },
                };
                const accepted = onLoaded(loadedNode);
                if (accepted === false) {
                    return;
                }
                publishedNode = loadedNode;
                publishedResult = result;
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

export const grandBouleDescriptor: WasmDeviceDescriptor = {
    requiresContent: false,
    matches: isGrandBouleDevice,
    runtime: noteSourceRuntime(),
    create({ context, deviceId, deviceType, signal, onLoaded, onRuntimeFailure: replaceRuntimeFailure }) {
        const pendingParams: Array<[string, number, number | undefined]> = [];
        let runtimeFailureMessage: string | null = null;
        let publishedNode: BuiltinDeviceNode | null = null;
        let publishedResult: GrandBouleNodeResult | null = null;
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
            if (publishedNode.grandBouleControls) {
                publishedNode.grandBouleControls.ready = false;
            }
            publishedNode.workerInstances = 0;
            pendingParams.length = 0;
            if (placeholder.grandBouleControls) {
                placeholder.grandBouleControls.setParam = () => {};
            }
            // The failed stand-in stays in the chain, so the device has not left
            // the project and its failure announces no removal.
            replaceRuntimeFailure?.(publishedNode, placeholder);
            publishedNode.controller?.destroy?.();
        };
        const onRuntimeFailure = (message: string): void => {
            if (runtimeFailureMessage !== null) {
                return;
            }
            runtimeFailureMessage = message;
            logger.warn(`[WebAudioEngine] ${deviceType} runtime failure: ${message}`);
            applyRuntimeFailure();
        };
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        placeholder.grandBouleControls = {
            ready: false,
            startPreviewNote: () => undefined,
            noteOn: () => {},
            noteOff: () => {},
            noteExpression: () => {},
            setParam: (name, value, sampleFrame) => {
                pendingParams.push([name, value, sampleFrame]);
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
        const loadPromise = createGrandBouleNode(context, undefined, onRuntimeFailure, signal)
            .then(async (result: GrandBouleNodeResult) => {
                if ((await waitForDeviceReady({ deviceType, result, signal })) === null) {
                    return;
                }
                if (runtimeFailureMessage !== null) {
                    result.destroy();
                    return;
                }
                for (const [name, value, sampleFrame] of pendingParams) {
                    result.setParam(name, value, sampleFrame);
                }
                const retirement = new AbortController();
                const destroy = (): void => {
                    if (loadedNode.grandBouleControls) {
                        loadedNode.grandBouleControls.ready = false;
                    }
                    retirement.abort();
                    result.destroy();
                };
                const loadedNode: BuiltinDeviceNode = {
                    deviceId,
                    type: deviceType,
                    nodes: [result.workletNode],
                    inputNode: result.workletNode,
                    outputNode: result.workletNode,
                    workerInstances: 1,
                    controller: {
                        ready: true,
                        noteOn: result.noteOn,
                        noteOff: result.noteOff,
                        setParam: result.setParam,
                        setSustain: result.setSustain,
                        setUnaCorda: result.setUnaCorda,
                        setSostenuto: result.setSostenuto,
                        noteOnMidi2: result.noteOnMidi2,
                        setTemperament: result.setTemperament,
                        allNotesOff: result.allNotesOff,
                        setBypass: result.setBypass,
                        destroy,
                    },
                    grandBouleControls: {
                        ready: true,
                        retirement: retirement.signal,
                        noteOn: result.noteOn,
                        noteOff: result.noteOff,
                        noteExpression: result.noteExpression,
                        startPreviewNote: result.startPreviewNote,
                        setParam: result.setParam,
                        setSustain: result.setSustain,
                        setUnaCorda: result.setUnaCorda,
                        setSostenuto: result.setSostenuto,
                        discardStoredPedals: result.discardStoredPedals,
                        noteOnMidi2: result.noteOnMidi2,
                        setTemperament: result.setTemperament,
                        allNotesOff: result.allNotesOff,
                        setBypass: result.setBypass,
                        destroy,
                    },
                };
                const accepted = onLoaded(loadedNode);
                if (accepted === false) {
                    return;
                }
                publishedNode = loadedNode;
                publishedResult = result;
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
