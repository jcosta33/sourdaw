import { logger } from '#/infra/logger/appLogger';

import { type BuiltinDeviceNode } from '../../models/AudioEngineState';

import { getAudioDeviceRuntimeSink } from '../audioDeviceRuntimeSink';
import {
    isBacteriaDevice,
    createBacteriaNode,
    extractBacteriaModAssignments,
    type BacteriaNodeModAssignment,
    type BacteriaNodeResult,
} from '../BacteriaNode';
import { isKneadDevice, createKneadNode, type KneadNodeResult } from '../KneadNode';
import { isProofChamberDevice, createProofChamberNode, type ProofChamberNodeResult } from '../ProofChamberNode';
import {
    effectRuntime,
    type WasmDeviceDescriptor,
    loadingBypassNode,
    waitForDeviceReady,
} from '../wasmDeviceDescriptorSupport';

export const proofChamberDescriptor: WasmDeviceDescriptor = {
    requiresContent: false,
    matches: isProofChamberDevice,
    runtime: effectRuntime({ kind: 'reported-when-ready' }),
    create({ context, collaborators, deviceId, deviceType, signal, onLoaded }) {
        const pendingParams: Array<[string, number]> = [];
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        placeholder.nativeDspControls = {
            setParam: (name, value) => {
                pendingParams.push([name, value]);
            },
            setBypass: () => {},
        };
        const loadPromise = createProofChamberNode(context, signal)
            .then(async (result: ProofChamberNodeResult) => {
                const readyData = await waitForDeviceReady({ deviceType, result, signal });
                if (!readyData) {
                    return;
                }
                const initialLatency = typeof readyData.latency === 'number' ? readyData.latency : 0;
                for (const [name, value] of pendingParams) {
                    result.setParam(name, value);
                }
                const accepted = onLoaded({
                    deviceId,
                    type: deviceType,
                    nodes: [result.workletNode],
                    inputNode: result.workletNode,
                    outputNode: result.workletNode,
                    dispose: result.destroy,
                    controller: {
                        setParam: result.setParam,
                        setBypass: result.setBypass,
                        destroy: () => {
                            result.destroy();
                            collaborators.clearReportedLatency(deviceId);
                        },
                    },
                    nativeDspControls: { setParam: result.setParam, setBypass: result.setBypass },
                });
                if (accepted !== false) {
                    collaborators.reportLatency(deviceId, (initialLatency / context.sampleRate) * 1000);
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

export const bacteriaDescriptor: WasmDeviceDescriptor = {
    requiresContent: false,
    matches: isBacteriaDevice,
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
        // The latest assignment table pushed before the worklet finished
        // loading. Replacement semantics make "latest wins" the correct
        // coalescing, the same way a pre-load scalar write collapses to its
        // newest value.
        let pendingModAssignments: readonly BacteriaNodeModAssignment[] | null = null;
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        let runtimeFailureMessage: string | null = null;
        let publishedNode: BuiltinDeviceNode | null = null;
        let publishedResult: BacteriaNodeResult | null = null;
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
            pendingModAssignments = null;
            placeholder.nativeDspControls = { setParam: () => {}, setBypass: () => {} };
            if (placeholder.controller) {
                placeholder.controller.setPatch = () => {};
            }
            replaceRuntimeFailure?.(publishedNode, placeholder);
            publishedResult.destroy();
            collaborators.clearReportedLatency(deviceId);
            getAudioDeviceRuntimeSink().updateBacteriaMeters(deviceId, {
                inputDb: 0,
                outputDb: 0,
                bandLevels: [0, 0, 0, 0, 0, 0],
                latency: 0,
            });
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
        // Same placeholder shape Grinder's uses: the descriptor owns its
        // pre-load queueing, with the assignments table collapsing to the
        // latest push. Without this, an assignment push landing while the
        // worklet was still loading would be dropped whole.
        placeholder.controller = {
            setParam: (name, value) => {
                pendingParams.push([name, value]);
            },
            setBypass: () => {},
            setPatch: (patch) => {
                const assignments = extractBacteriaModAssignments(patch);
                if (assignments) {
                    pendingModAssignments = assignments;
                }
            },
        };
        const controlTarget = trackId && parameterIds ? { trackId, deviceId, deviceType, parameterIds } : undefined;
        const loadPromise = createBacteriaNode(context, undefined, signal, controlTarget, onRuntimeFailure)
            .then(async (result: BacteriaNodeResult) => {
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
                const initialLatency = typeof readyData.latency === 'number' ? readyData.latency : 0;
                collaborators.reportLatency(deviceId, (initialLatency / context.sampleRate) * 1000);

                for (const [name, value] of pendingParams) {
                    result.setParam(name, value);
                }
                if (pendingModAssignments) {
                    result.setModAssignments(pendingModAssignments);
                }
                result.onLatencyChanged((latency) => {
                    collaborators.reportLatency(deviceId, (latency / context.sampleRate) * 1000);
                });
                result.onMeterData((data) => {
                    getAudioDeviceRuntimeSink().updateBacteriaMeters(deviceId, data);
                });
                const loadedNode: BuiltinDeviceNode = {
                    deviceId,
                    type: deviceType,
                    nodes: [result.workletNode],
                    inputNode: result.workletNode,
                    outputNode: result.workletNode,
                    dispose: result.destroy,
                    controller: {
                        setParam: result.setParam,
                        setBypass: result.setBypass,
                        // The structured table arrives spelled as a patch, so
                        // Bacteria's patch door carries only its assignment
                        // table; every other key is ignored.
                        setPatch: (patch) => {
                            const assignments = extractBacteriaModAssignments(patch);
                            if (assignments) {
                                result.setModAssignments(assignments);
                            }
                        },
                        // Reached through the engine's generic controller sweep
                        // (`stopAllScheduled`), like Grinder's: an engine-level
                        // re-init or program change must leave the bands silent
                        // whatever tails they held.
                        reset: result.reset,
                        destroy: () => {
                            result.destroy();
                            collaborators.clearReportedLatency(deviceId);
                            getAudioDeviceRuntimeSink().updateBacteriaMeters(deviceId, {
                                inputDb: 0,
                                outputDb: 0,
                                bandLevels: [0, 0, 0, 0, 0, 0],
                                latency: 0,
                            });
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

export const kneadDescriptor: WasmDeviceDescriptor = {
    requiresContent: false,
    matches: isKneadDevice,
    runtime: effectRuntime({ kind: 'pdc-default-zero' }),
    create({ context, collaborators, deviceId, deviceType, transportSAB, signal, onLoaded }) {
        const pendingParams: Array<[string, number | number[]]> = [];
        // `AudioEngine.syncKneadState` fans out to every device node on the
        // strip with no readiness gate, so a loading Knead is a reachable
        // target — and the only push a freshly added one gets is the trackStore
        // mutation that added it, which lands while this load is still in
        // flight. Nothing re-pushes on load, so an unlatched write leaves the
        // clip playing unshifted until some unrelated edit happens to sync
        // again. One slot, not a queue: the payload is a whole-track clip
        // snapshot rebuilt per call, so the newest one supersedes every earlier
        // one and replaying an older one would undo later edits.
        let pendingState: Record<string, unknown> | null = null;
        const placeholder = loadingBypassNode(context, deviceId, deviceType);
        const loadingControls: NonNullable<BuiltinDeviceNode['kneadControls']> = {
            ready: false,
            updateState: (clips) => {
                pendingState = clips;
            },
            setParam: (name, value) => {
                pendingParams.push([name, value]);
            },
            setBypass: () => {},
            destroy: () => {},
        };
        placeholder.kneadControls = loadingControls;
        // This placeholder outlives the load on every outcome, not just the bad
        // ones: an abort or a failure leaves it on the strip because TrackNode
        // only marks the device failed, and even a *successful* promotion can
        // put it straight back — `rollbackPromotedDevice` reinstates this exact
        // object when the post-promotion rebuild throws. Either way its
        // `updateState` keeps being called for the lifetime of the track, with
        // the load promise settled and nothing left to drain the slot, so a
        // still-capturing latch pins the last clip snapshot — note blobs and
        // their per-blob pitch curves included — until the track is removed.
        const abandonPendingState = (): void => {
            pendingState = null;
            loadingControls.updateState = () => {};
        };
        const loadPromise = createKneadNode(context, transportSAB, signal)
            .then(async (result: KneadNodeResult) => {
                const readyData = await waitForDeviceReady({ deviceType, result, signal });
                if (readyData === null) {
                    abandonPendingState();
                    return;
                }
                // Knead delays its track by a whole analysis frame even at zero
                // shift. Report it so PDC offsets the track; without this the vocal
                // sat ~43 ms behind the mix on three shipped templates.
                const initialLatency = typeof readyData.latency === 'number' ? readyData.latency : 0;
                collaborators.reportLatency(deviceId, (initialLatency / context.sampleRate) * 1000);

                for (const [name, value] of pendingParams) {
                    result.setParam(name, value);
                }
                // Strictly after the readiness gate: an aborted load has already
                // destroyed `result`, and pushing a snapshot into it would post
                // to a closed worklet port.
                if (pendingState) {
                    result.updateState(pendingState);
                }
                // Removing the device must retract its PDC entry; a stale entry
                // keeps compensating a delay that is no longer in the graph.
                // TrackNode.removeDevice prefers controller.destroy over dispose,
                // so this is the reachable teardown path.
                const destroy = (): void => {
                    result.destroy();
                    collaborators.clearReportedLatency(deviceId);
                };
                onLoaded({
                    deviceId,
                    type: deviceType,
                    nodes: [result.workletNode],
                    inputNode: result.workletNode,
                    outputNode: result.workletNode,
                    dispose: result.destroy,
                    controller: {
                        ready: true,
                        updateState: result.updateState,
                        setParam: result.setParam,
                        setBypass: result.setBypass,
                        destroy,
                    },
                    kneadControls: {
                        ready: true,
                        updateState: result.updateState,
                        setParam: result.setParam,
                        setBypass: result.setBypass,
                        destroy,
                    },
                });
                // The replay has happened (or the promotion was rejected and
                // there is nothing left to replay into), so the loading latch
                // must go inert whatever promotion did with the node. The
                // sibling descriptors capture `onLoaded`'s return to gate the
                // work that follows it; here the only work that follows is this
                // abandon, and it is right on both outcomes — gating it would
                // leave a rejected promotion capturing forever, which is the
                // one case that most needs it.
                abandonPendingState();
                return;
            })
            .catch((error) => {
                abandonPendingState();
                logger.warn(`[WebAudioEngine] ${deviceType} failed: ${error}`);
                return;
            });
        return { placeholder, loadPromise };
    },
};
