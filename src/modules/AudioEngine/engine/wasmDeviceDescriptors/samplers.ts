import { logger } from '#/infra/logger/appLogger';

import { type BuiltinDeviceNode } from '../../models/AudioEngineState';

import { getAudioDeviceRuntimeSink } from '../audioDeviceRuntimeSink';
import { createCrumbsPreparation } from '../createCrumbsPreparation';
import { isCrumbsDevice, createCrumbsNode, type CrumbsNodeResult } from '../CrumbsNode';
import { isLevainDevice, createLevainNode, type LevainNodeResult } from '../LevainNode';
import {
    type WasmDeviceDescriptor,
    loadingBypassNode,
    noteSourceRuntime,
    waitForDeviceReady,
} from '../wasmDeviceDescriptorSupport';

export const levainDescriptor: WasmDeviceDescriptor = {
    requiresContent: true,
    matches: isLevainDevice,
    runtime: noteSourceRuntime(),
    create({
        context,
        deviceId,
        deviceType,
        signal,
        onLoaded,
        onContentLoadSettled,
        onContentProgress,
        onRuntimeFailure: replaceRuntimeFailure,
        onRuntimeRecovery: requestRuntimeRecovery,
    }) {
        const pendingParams: Array<[string, number]> = [];
        let runtimeFailureMessage: string | null = null;
        let publishedNode: BuiltinDeviceNode | null = null;
        let publishedResult: LevainNodeResult | null = null;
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
            if (publishedNode.levainControls) {
                publishedNode.levainControls.ready = false;
            }
            const replaced = replaceRuntimeFailure?.(publishedNode, placeholder);
            if (replaced === false) {
                return;
            }
            getAudioDeviceRuntimeSink().setLevainEngineReady({ deviceId, isReady: false });
            publishedNode.controller?.destroy?.();
            if (replaced === true) {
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
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        placeholder.levainControls = {
            ready: false,
            noteOn: () => {},
            noteOff: () => {},
            noteExpression: () => {},
            allNotesOff: () => {},
            handleCc: () => {},
            setParam: (name, value) => {
                pendingParams.push([name, value]);
            },
            setBypass: () => {},
            destroy: () => {},
        };
        const loadPromise = createLevainNode(context, undefined, onRuntimeFailure, signal)
            .then(async (result: LevainNodeResult) => {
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
                // Every teardown route ends this node's registration: a port left
                // registered would take later sample loads after the processor
                // closed it, and they would never settle. The port names this
                // node's own registration, so a rejected or superseded node
                // leaves a newer registration under the same id alone.
                const destroy = (): void => {
                    result.destroy();
                    try {
                        getAudioDeviceRuntimeSink().unregisterLevainDevice(deviceId, result.workletNode.port);
                    } catch (error) {
                        logger.warn(`[WebAudioEngine] ${deviceType} unregister failed: ${String(error)}`);
                    }
                };
                const loadedNode: BuiltinDeviceNode = {
                    deviceId,
                    type: deviceType,
                    nodes: [result.workletNode],
                    inputNode: result.workletNode,
                    outputNode: result.workletNode,
                    dispose: destroy,
                    controller: {
                        ready: true,
                        noteOn: result.noteOn,
                        noteOff: result.noteOff,
                        allNotesOff: result.allNotesOff,
                        handleCc: result.handleCc,
                        setParam: result.setParam,
                        setBypass: result.setBypass,
                        destroy,
                    },
                    levainControls: {
                        ready: true,
                        noteOn: result.noteOn,
                        noteOff: result.noteOff,
                        noteExpression: result.noteExpression,
                        allNotesOff: result.allNotesOff,
                        handleCc: result.handleCc,
                        discardStoredCc: result.discardStoredCc,
                        setParam: result.setParam,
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
                const contentOutcome = await getAudioDeviceRuntimeSink().registerLevainDevice({
                    deviceId,
                    device: {
                        setParam: result.setParam,
                        handleCc: result.handleCc,
                    },
                    port: result.workletNode.port,
                    onProgress: onContentProgress,
                });
                onContentLoadSettled?.(contentOutcome);
                getAudioDeviceRuntimeSink().setLevainEngineReady({ deviceId, isReady: contentOutcome === 'ready' });
                return;
            })
            .catch((error) => {
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${error}`);
                return;
            });
        return { placeholder, loadPromise };
    },
};

export const crumbsDescriptor: WasmDeviceDescriptor = {
    requiresContent: true,
    matches: isCrumbsDevice,
    runtime: noteSourceRuntime(),
    create({
        context,
        deviceId,
        deviceType,
        signal,
        onLoaded,
        onContentLoadSettled,
        onRuntimeFailure: replaceRuntimeFailure,
        onRuntimeRecovery: requestRuntimeRecovery,
    }) {
        const pendingParams: Array<[string, number]> = [];
        let runtimeFailureMessage: string | null = null;
        let publishedNode: BuiltinDeviceNode | null = null;
        let publishedResult: CrumbsNodeResult | null = null;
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
            if (publishedNode.crumbsControls) {
                publishedNode.crumbsControls.ready = false;
            }
            const replaced = replaceRuntimeFailure?.(publishedNode, placeholder);
            if (replaced === false) {
                return;
            }
            publishedNode.controller?.destroy?.();
            if (replaced === true) {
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
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        placeholder.crumbsControls = {
            ready: false,
            startPadAudition: () => undefined,
            noteOn: () => {},
            noteOff: () => {},
            allNotesOff: () => {},
            setParam: (name, value) => {
                pendingParams.push([name, value]);
            },
            setMode: () => {},
            setBypass: () => {},
            destroy: () => {},
        };
        const loadPromise = createCrumbsNode(context, undefined, onRuntimeFailure, signal)
            .then(async (result: CrumbsNodeResult) => {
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
                const preparation = createCrumbsPreparation(deviceId, deviceType, result.workletNode.port, signal);
                const destroy = (): void => {
                    preparation.dispose();
                    result.destroy();
                };
                const loadedNode: BuiltinDeviceNode = {
                    deviceId,
                    type: deviceType,
                    nodes: [result.workletNode],
                    inputNode: result.workletNode,
                    outputNode: result.workletNode,
                    dispose: destroy,
                    controller: {
                        ready: true,
                        noteOn: result.noteOn,
                        noteOff: result.noteOff,
                        allNotesOff: result.allNotesOff,
                        setParam: result.setParam,
                        setBypass: result.setBypass,
                        destroy,
                    },
                    crumbsControls: {
                        ready: true,
                        startPadAudition: result.startPadAudition,
                        noteOn: result.noteOn,
                        noteOff: result.noteOff,
                        allNotesOff: result.allNotesOff,
                        setParam: result.setParam,
                        setMode: result.setMode,
                        refreshSample: preparation.refresh,
                        setBypass: result.setBypass,
                        destroy,
                    },
                };
                const accepted = onLoaded(loadedNode);
                if (accepted === false) {
                    onContentLoadSettled?.('cancelled');
                    return;
                }
                publishedNode = loadedNode;
                publishedResult = result;
                applyRuntimeFailure();
                if (runtimeFailureHandled) {
                    onContentLoadSettled?.('failed');
                    return;
                }
                // Load the project's sample into the live instance through the
                // same use case the offline chain awaits, so the two registries
                // cannot configure two different engines.
                try {
                    const outcome = await preparation.start();
                    onContentLoadSettled?.(outcome);
                } catch (error) {
                    onContentLoadSettled?.('failed');
                    throw error;
                }
                return;
            })
            .catch((error) => {
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${error}`);
                return;
            });
        return { placeholder, loadPromise };
    },
};
