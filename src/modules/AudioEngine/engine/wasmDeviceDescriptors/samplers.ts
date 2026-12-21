import { logger } from '#/infra/logger/appLogger';

import { type BuiltinDeviceNode } from '../../models/AudioEngineState';
import { getAudioDeviceRuntimeSink } from '../audioDeviceRuntimeSink';
import { createCrumbsPreparation } from '../createCrumbsPreparation';
import { isCrumbsDevice, createCrumbsNode, type CrumbsNodeResult } from '../CrumbsNode';
import { isLevainDevice, createLevainNode, type LevainNodeResult } from '../LevainNode';
import {
    type WasmDeviceCreateDeps,
    type WasmDeviceDescriptor,
    loadingBypassNode,
    noteSourceRuntime,
    waitForDeviceReady,
} from '../wasmDeviceDescriptorSupport';

type LevainLoadState = {
    pendingParams: Array<[string, number]>;
    runtimeFailureMessage: string | null;
    publishedNode: BuiltinDeviceNode | null;
    publishedResult: LevainNodeResult | null;
    runtimeFailureHandled: boolean;
};

type LevainPublishContext = {
    state: LevainLoadState;
    deviceId: string;
    deviceType: string;
    signal: AbortSignal | undefined;
    onLoaded: WasmDeviceCreateDeps['onLoaded'];
    onContentLoadSettled: WasmDeviceCreateDeps['onContentLoadSettled'];
    onContentProgress: WasmDeviceCreateDeps['onContentProgress'];
    applyRuntimeFailure: () => void;
};

type CrumbsLoadState = {
    pendingParams: Array<[string, number]>;
    runtimeFailureMessage: string | null;
    publishedNode: BuiltinDeviceNode | null;
    publishedResult: CrumbsNodeResult | null;
    runtimeFailureHandled: boolean;
};

type CrumbsPublishContext = {
    state: CrumbsLoadState;
    deviceId: string;
    deviceType: string;
    signal: AbortSignal | undefined;
    onLoaded: WasmDeviceCreateDeps['onLoaded'];
    onContentLoadSettled: WasmDeviceCreateDeps['onContentLoadSettled'];
    applyRuntimeFailure: () => void;
};

function levainFailureNode(state: LevainLoadState): BuiltinDeviceNode | null {
    if (
        state.runtimeFailureHandled ||
        state.runtimeFailureMessage === null ||
        state.publishedNode === null ||
        state.publishedResult === null
    ) {
        return null;
    }
    return state.publishedNode;
}

async function publishLevainResult(result: LevainNodeResult, context: LevainPublishContext): Promise<void> {
    const { state, deviceId, deviceType, signal, onLoaded, onContentLoadSettled, onContentProgress } = context;
    if ((await waitForDeviceReady({ deviceType, result, signal })) === null) {
        return;
    }
    if (state.runtimeFailureMessage !== null) {
        result.destroy();
        return;
    }
    for (const [name, value] of state.pendingParams) {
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
    state.publishedNode = loadedNode;
    state.publishedResult = result;
    context.applyRuntimeFailure();
    if (state.runtimeFailureHandled) {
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
}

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
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        const state: LevainLoadState = {
            pendingParams: [],
            runtimeFailureMessage: null,
            publishedNode: null,
            publishedResult: null,
            runtimeFailureHandled: false,
        };
        const applyRuntimeFailure = (): void => {
            const publishedNode = levainFailureNode(state);
            if (publishedNode === null) {
                return;
            }
            state.runtimeFailureHandled = true;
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
            if (state.runtimeFailureMessage !== null) {
                return;
            }
            state.runtimeFailureMessage = message;
            logger.warn(`[WebAudioEngine] ${deviceType} runtime failure: ${message}`);
            applyRuntimeFailure();
        };
        placeholder.levainControls = {
            ready: false,
            noteOn: () => {},
            noteOff: () => {},
            noteExpression: () => {},
            allNotesOff: () => {},
            handleCc: () => {},
            setParam: (name, value) => {
                state.pendingParams.push([name, value]);
            },
            setBypass: () => {},
            destroy: () => {},
        };
        const publishContext: LevainPublishContext = {
            state,
            deviceId,
            deviceType,
            signal,
            onLoaded,
            onContentLoadSettled,
            onContentProgress,
            applyRuntimeFailure,
        };
        const loadPromise = createLevainNode(context, undefined, onRuntimeFailure, signal)
            .then((result: LevainNodeResult) => publishLevainResult(result, publishContext))
            .catch((error) => {
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${String(error)}`);
                return;
            });
        return { placeholder, loadPromise };
    },
};

function crumbsFailureNode(state: CrumbsLoadState): BuiltinDeviceNode | null {
    if (
        state.runtimeFailureHandled ||
        state.runtimeFailureMessage === null ||
        state.publishedNode === null ||
        state.publishedResult === null
    ) {
        return null;
    }
    return state.publishedNode;
}

async function publishCrumbsResult(result: CrumbsNodeResult, context: CrumbsPublishContext): Promise<void> {
    const { state, deviceId, deviceType, signal, onLoaded, onContentLoadSettled } = context;
    if ((await waitForDeviceReady({ deviceType, result, signal })) === null) {
        return;
    }
    if (state.runtimeFailureMessage !== null) {
        result.destroy();
        return;
    }
    for (const [name, value] of state.pendingParams) {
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
    state.publishedNode = loadedNode;
    state.publishedResult = result;
    context.applyRuntimeFailure();
    if (state.runtimeFailureHandled) {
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
}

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
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        const state: CrumbsLoadState = {
            pendingParams: [],
            runtimeFailureMessage: null,
            publishedNode: null,
            publishedResult: null,
            runtimeFailureHandled: false,
        };
        const applyRuntimeFailure = (): void => {
            const publishedNode = crumbsFailureNode(state);
            if (publishedNode === null) {
                return;
            }
            state.runtimeFailureHandled = true;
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
            if (state.runtimeFailureMessage !== null) {
                return;
            }
            state.runtimeFailureMessage = message;
            logger.warn(`[WebAudioEngine] ${deviceType} runtime failure: ${message}`);
            applyRuntimeFailure();
        };
        placeholder.crumbsControls = {
            ready: false,
            startPadAudition: () => undefined,
            noteOn: () => {},
            noteOff: () => {},
            allNotesOff: () => {},
            setParam: (name, value) => {
                state.pendingParams.push([name, value]);
            },
            setMode: () => {},
            setBypass: () => {},
            destroy: () => {},
        };
        const publishContext: CrumbsPublishContext = {
            state,
            deviceId,
            deviceType,
            signal,
            onLoaded,
            onContentLoadSettled,
            applyRuntimeFailure,
        };
        const loadPromise = createCrumbsNode(context, undefined, onRuntimeFailure, signal)
            .then((result: CrumbsNodeResult) => publishCrumbsResult(result, publishContext))
            .catch((error) => {
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${String(error)}`);
                return;
            });
        return { placeholder, loadPromise };
    },
};
