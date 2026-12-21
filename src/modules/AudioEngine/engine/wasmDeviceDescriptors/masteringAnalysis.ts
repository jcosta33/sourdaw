import { logger } from '#/infra/logger/appLogger';

import { type BuiltinDeviceNode } from '../../models/AudioEngineState';
import { getAudioDeviceRuntimeSink } from '../audioDeviceRuntimeSink';
import { isProofDevice, createProofNode, type ProofNodeResult } from '../ProofNode';
import { isScoringDevice, createScoringNode, type ScoringNodeResult } from '../ScoringNode';
import {
    effectRuntime,
    type WasmDeviceCreateDeps,
    type WasmDeviceDescriptor,
    loadingBypassNode,
    waitForDeviceReady,
} from '../wasmDeviceDescriptorSupport';

type ProofLoadState = {
    pendingParams: Array<[string, number]>;
    runtimeFailureMessage: string | null;
    publishedNode: BuiltinDeviceNode | null;
    publishedResult: ProofNodeResult | null;
    runtimeFailureHandled: boolean;
    runtimeResourcesReleased: boolean;
};

type ProofLoadContext = {
    state: ProofLoadState;
    audioContext: AudioContext;
    collaborators: WasmDeviceCreateDeps['collaborators'];
    deviceId: string;
    deviceType: string;
    signal: AbortSignal | undefined;
    isCurrent: (() => boolean) | undefined;
    onLoaded: WasmDeviceCreateDeps['onLoaded'];
    placeholder: BuiltinDeviceNode;
    replaceRuntimeFailure: WasmDeviceCreateDeps['onRuntimeFailure'];
};

/**
 * Idempotent teardown for a Proof node that already reached the graph.
 *
 * Every exit taken after `registerProofDevice` runs this one path —
 * rejected promotion, ordinary controller disposal, a terminal runtime
 * fault and a failed publish alike — because each of them leaves the
 * graph without this device. Anything left behind is inherited by the
 * next device that takes this id: a stale reported latency skews PDC, a
 * live control registration routes Proof writes into a node that is no
 * longer in the signal path, and a stale meter frame paints the previous
 * device's LUFS and gain reduction onto the replacement until its first
 * frame arrives.
 */
function releaseProofRuntimeResources(result: ProofNodeResult, context: ProofLoadContext): void {
    if (context.state.runtimeResourcesReleased) {
        return;
    }
    context.state.runtimeResourcesReleased = true;
    try {
        result.destroy();
    } catch (cleanupError) {
        logger.warn(`[WebAudioEngine] ${context.deviceType} cleanup failed: ${String(cleanupError)}`);
    }
    context.collaborators.clearReportedLatency(context.deviceId);
    try {
        getAudioDeviceRuntimeSink().unregisterProofDevice(context.deviceId);
    } catch (error) {
        // The device may already be unregistered from the Proof store; teardown proceeds.
        void error;
    }
    // Separately guarded: an unregister that throws must not strand the
    // meter telemetry it was supposed to be followed by.
    try {
        getAudioDeviceRuntimeSink().clearProofMeters(context.deviceId);
    } catch (error) {
        // The instance may already be gone from the Proof store; teardown proceeds.
        void error;
    }
}

// Demotion is terminal and unrecoverable, so it must run only once the
// worklet has actually reported a fault. A fault raised before the node
// is published is held in `runtimeFailureMessage` and drained at the
// publish site; a healthy load never enters this body at all.
function applyProofRuntimeFailure(context: ProofLoadContext): void {
    const { state, placeholder } = context;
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
    const terminalControls = { ready: false, setParam: () => {}, setBypass: () => {}, destroy: () => {} };
    placeholder.nativeDspControls = terminalControls;
    // TrackNode keeps the placeholder controller after demotion. Replace
    // that exact write surface too: otherwise automation retains values
    // in the pre-ready queue after this terminal no-recovery state.
    placeholder.controller = terminalControls;
    context.replaceRuntimeFailure?.(publishedNode, placeholder);
    releaseProofRuntimeResources(publishedResult, context);
}

function onProofRuntimeFailure(message: string, context: ProofLoadContext): void {
    if (context.state.runtimeFailureMessage !== null) {
        return;
    }
    context.state.runtimeFailureMessage = message;
    logger.warn(`[WebAudioEngine] ${context.deviceType} runtime failure: ${message}`);
    applyProofRuntimeFailure(context);
}

async function publishProofResult(result: ProofNodeResult, context: ProofLoadContext): Promise<void> {
    const { state, audioContext, collaborators, deviceId, deviceType, signal, isCurrent, onLoaded } = context;
    const readyData = await waitForDeviceReady({ deviceType, result, signal });
    if (!readyData) {
        return;
    }
    if (isCurrent?.() === false) {
        result.destroy();
        return;
    }
    const initialLatency = typeof readyData.latency === 'number' ? readyData.latency : 0;
    collaborators.reportLatency(deviceId, (initialLatency / audioContext.sampleRate) * 1000);
    const runtimeSink = getAudioDeviceRuntimeSink();
    try {
        runtimeSink.registerProofDevice({
            deviceId,
            bridge: {
                reorderModules: result.reorderModules,
                resetIntegrated: result.resetIntegrated,
            },
        });
        for (const [name, value] of state.pendingParams) {
            result.setParam(name, value);
        }
        // Proof owns restoration and validation. Its complete patch
        // sync must be the final writer over raw pre-ready values.
        runtimeSink.syncProofPatch(deviceId);

        result.onLatencyChanged((latency) => {
            collaborators.reportLatency(deviceId, (latency / audioContext.sampleRate) * 1000);
        });
        result.onMeterData((data) => {
            runtimeSink.updateProofMeters(deviceId, data);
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
                    releaseProofRuntimeResources(result, context);
                },
            },
            nativeDspControls: { setParam: result.setParam, setBypass: result.setBypass },
        };
        const accepted = onLoaded(loadedNode);
        if (accepted === false) {
            // A refused promotion is a removal: the graph never took
            // this node, so it must leave nothing of itself behind.
            releaseProofRuntimeResources(result, context);
            return;
        }
        state.publishedNode = loadedNode;
        state.publishedResult = result;
        applyProofRuntimeFailure(context);
    } catch (error) {
        releaseProofRuntimeResources(result, context);
        throw error;
    }
    return;
}

export const proofDescriptor: WasmDeviceDescriptor = {
    requiresContent: false,
    matches: isProofDevice,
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
        const state: ProofLoadState = {
            pendingParams: [],
            runtimeFailureMessage: null,
            publishedNode: null,
            publishedResult: null,
            runtimeFailureHandled: false,
            runtimeResourcesReleased: false,
        };
        const loadingControls: {
            setParam(name: string, value: number): void;
            setBypass(bypassed: boolean): void;
        } = {
            setParam: (name, value) => {
                state.pendingParams.push([name, value]);
            },
            setBypass: () => {},
        };
        placeholder.nativeDspControls = loadingControls;
        placeholder.controller = loadingControls;
        // Supplying the target fields at all selects live control. Whether the
        // supplied values bind is `createProofNode`'s decision: it rejects an
        // out-of-bounds id and leaves every control inert. Testing the values
        // for truthiness here would turn an invalid target back into "no target
        // supplied", which selects the legacy raw-param path and routes writes
        // around the target, generation and sequence binding instead of
        // stopping at it.
        let controlTarget:
            { trackId: string; deviceId: string; deviceType: string; parameterIds: readonly string[] } | undefined;
        if (trackId !== undefined && parameterIds !== undefined) {
            controlTarget = { trackId, deviceId, deviceType, parameterIds };
        }
        const loadContext: ProofLoadContext = {
            state,
            audioContext: context,
            collaborators,
            deviceId,
            deviceType,
            signal,
            isCurrent,
            onLoaded,
            placeholder,
            replaceRuntimeFailure,
        };
        const loadPromise = createProofNode(context, undefined, signal, controlTarget, (message) =>
            onProofRuntimeFailure(message, loadContext)
        )
            .then((result: ProofNodeResult) => publishProofResult(result, loadContext))
            .catch((error) => {
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${String(error)}`);
                return;
            });
        return { placeholder, loadPromise };
    },
};

export const scoringDescriptor: WasmDeviceDescriptor = {
    requiresContent: false,
    matches: isScoringDevice,
    runtime: effectRuntime({ kind: 'pdc-default-zero' }),
    create({ context, deviceId, deviceType, signal, onLoaded }) {
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        placeholder.nativeDspControls = { setParam: () => {}, setBypass: () => {} };
        placeholder.scoringControls = {
            importScala: () => Promise.resolve({ ok: false }),
            importTun: () => Promise.resolve({ ok: false }),
        };
        const loadPromise = createScoringNode(context, signal)
            .then(async (result: ScoringNodeResult) => {
                if ((await waitForDeviceReady({ deviceType, result, signal })) === null) {
                    return;
                }
                result.onTelemetry((data) => {
                    getAudioDeviceRuntimeSink().updateTunerTelemetry(deviceId, {
                        frequency: data.frequency,
                        cents: data.cents,
                        confidence: data.confidence,
                        noteIndex: data.noteIndex,
                        octave: data.octave,
                        midiNote: data.midiNote,
                        noteName: data.noteName,
                        active: data.active,
                        polyStrings: data.polyStrings,
                    });
                });
                onLoaded({
                    deviceId,
                    type: deviceType,
                    nodes: [result.workletNode],
                    inputNode: result.workletNode,
                    outputNode: result.workletNode,
                    controller: { setParam: result.setParam, setBypass: result.setBypass, destroy: result.destroy },
                    nativeDspControls: { setParam: result.setParam, setBypass: result.setBypass },
                    scoringControls: { importScala: result.importScala, importTun: result.importTun },
                });
                return;
            })
            .catch((error) => {
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${String(error)}`);
                return;
            });
        return { placeholder, loadPromise };
    },
};
