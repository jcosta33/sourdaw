import { logger } from '#/infra/logger/appLogger';

import { type BuiltinDeviceNode } from '../../models/AudioEngineState';
import { getAudioDeviceRuntimeSink } from '../audioDeviceRuntimeSink';
import { createCrumbsPreparation } from '../createCrumbsPreparation';
import { createCrumbsTelemetryPoll } from '../createCrumbsTelemetryPoll';
import { isCrumbsDevice, createCrumbsNode, type CrumbsNodeResult } from '../CrumbsNode';
import {
    type WasmDeviceCreateDeps,
    type WasmDeviceDescriptor,
    handleDeviceLoadFailure,
    loadingBypassNode,
    noteSourceRuntime,
    waitForDeviceReady,
} from '../wasmDeviceDescriptorSupport';

type CrumbsLoadState = {
    pendingParams: Array<[string, number]>;
    runtimeFailureMessage: string | null;
    publishedNode: BuiltinDeviceNode | null;
    publishedResult: CrumbsNodeResult | null;
    runtimeFailureHandled: boolean;
    stopTelemetry: () => void;
};

type CrumbsPublishContext = {
    telemetry: ReturnType<ReturnType<typeof getAudioDeviceRuntimeSink>['acquireCrumbsTelemetry']>;
    state: CrumbsLoadState;
    deviceId: string;
    deviceType: string;
    signal: AbortSignal | undefined;
    onLoaded: WasmDeviceCreateDeps['onLoaded'];
    onContentLoadSettled: WasmDeviceCreateDeps['onContentLoadSettled'];
    applyRuntimeFailure: () => void;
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

function createLoadedCrumbsNode({
    result,
    deviceId,
    deviceType,
    preparation,
    destroy,
}: {
    result: CrumbsNodeResult;
    deviceId: string;
    deviceType: string;
    preparation: ReturnType<typeof createCrumbsPreparation>;
    destroy: () => void;
}): BuiltinDeviceNode {
    return {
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
}

function acceptCrumbsNode(context: CrumbsPublishContext, node: BuiltinDeviceNode, destroy: () => void): boolean {
    const { telemetry, onLoaded, onContentLoadSettled } = context;
    if (!telemetry.isPending()) {
        destroy();
        onContentLoadSettled?.('cancelled');
        return false;
    }
    if (onLoaded(node) === false) {
        telemetry.release();
        onContentLoadSettled?.('cancelled');
        return false;
    }
    if (!telemetry.promote()) {
        destroy();
        onContentLoadSettled?.('cancelled');
        return false;
    }
    return true;
}

async function publishCrumbsResult(result: CrumbsNodeResult, context: CrumbsPublishContext): Promise<void> {
    const { state, deviceId, deviceType, signal, onContentLoadSettled } = context;
    if ((await waitForDeviceReady({ deviceType, result, signal })) === null) {
        context.telemetry.release();
        return;
    }
    if (state.runtimeFailureMessage !== null) {
        context.telemetry.release();
        result.destroy();
        return;
    }
    for (const [name, value] of state.pendingParams) {
        result.setParam(name, value);
    }
    const preparation = createCrumbsPreparation(deviceId, deviceType, result.workletNode.port, signal);
    const destroy = (): void => {
        state.stopTelemetry();
        preparation.dispose();
        result.destroy();
    };
    const loadedNode = createLoadedCrumbsNode({ result, deviceId, deviceType, preparation, destroy });
    if (!acceptCrumbsNode(context, loadedNode, destroy)) {
        return;
    }
    state.publishedNode = loadedNode;
    state.publishedResult = result;
    state.stopTelemetry = createCrumbsTelemetryPoll(result.workletNode.port, context.telemetry);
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

function configureCrumbsPlaceholder(placeholder: BuiltinDeviceNode, state: CrumbsLoadState): void {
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
            stopTelemetry: () => {},
        };
        const applyRuntimeFailure = (): void => {
            const publishedNode = crumbsFailureNode(state);
            if (publishedNode === null) {
                return;
            }
            state.runtimeFailureHandled = true;
            state.stopTelemetry();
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
        configureCrumbsPlaceholder(placeholder, state);
        const telemetry = getAudioDeviceRuntimeSink().acquireCrumbsTelemetry(deviceId);
        state.stopTelemetry = telemetry.release;
        signal?.addEventListener('abort', () => state.stopTelemetry(), { once: true });
        const publishContext: CrumbsPublishContext = {
            telemetry,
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
                telemetry.release();
                return handleDeviceLoadFailure(deviceType, signal, error);
            });
        return { placeholder, loadPromise };
    },
};
