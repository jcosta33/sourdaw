import { type BuiltinDeviceNode } from '../../models/AudioEngineState';
import { getAudioDeviceRuntimeSink } from '../audioDeviceRuntimeSink';
import { type CrustNodeResult } from '../CrustNode';
import { type FermenterNodeResult } from '../FermenterNode';
import { type GlutenNodeResult } from '../GlutenNode';
import { type GrandBouleNodeResult } from '../GrandBouleNode';
import { type ToasterNodeResult } from '../ToasterNode';
import { type WasmDeviceCreateDeps, waitForDeviceReady } from '../wasmDeviceDescriptorSupport';

export type FermenterLoadState = {
    pendingParams: Array<[string, number | number[]]>;
    pendingPatch: Record<string, unknown> | null;
    runtimeFailureMessage: string | null;
    publishedNode: BuiltinDeviceNode | null;
    runtimeFailureHandled: boolean;
};

export type FermenterPublishContext = {
    state: FermenterLoadState;
    deviceId: string;
    deviceType: string;
    signal: AbortSignal | undefined;
    onLoaded: WasmDeviceCreateDeps['onLoaded'];
    applyRuntimeFailure: () => void;
};

export type ToasterLoadState = {
    pendingParams: Array<[string, number]>;
    runtimeFailureMessage: string | null;
    publishedNode: BuiltinDeviceNode | null;
    publishedResult: ToasterNodeResult | null;
    runtimeFailureHandled: boolean;
};

export type ToasterPublishContext = {
    state: ToasterLoadState;
    deviceId: string;
    deviceType: string;
    signal: AbortSignal | undefined;
    onLoaded: WasmDeviceCreateDeps['onLoaded'];
    applyRuntimeFailure: () => void;
};

export type GrandBouleLoadState = {
    pendingParams: Array<[string, number, number | undefined]>;
    runtimeFailureMessage: string | null;
    publishedNode: BuiltinDeviceNode | null;
    publishedResult: GrandBouleNodeResult | null;
    runtimeFailureHandled: boolean;
};

export type GrandBoulePublishContext = {
    state: GrandBouleLoadState;
    deviceId: string;
    deviceType: string;
    signal: AbortSignal | undefined;
    onLoaded: WasmDeviceCreateDeps['onLoaded'];
    applyRuntimeFailure: () => void;
};

export async function publishFermenterResult(
    result: FermenterNodeResult,
    context: FermenterPublishContext
): Promise<void> {
    const { state, deviceId, deviceType, signal, onLoaded } = context;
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
    if (state.pendingPatch) {
        result.setPatch(state.pendingPatch);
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
    state.publishedNode = loadedNode;
    const telemetry = getAudioDeviceRuntimeSink().acquireFermenterTelemetry(deviceId);
    releaseTelemetry = telemetry.release;
    if (isDestroyed()) {
        releaseTelemetry();
        return;
    }
    result.onTelemetry(telemetry.publish);
    context.applyRuntimeFailure();
    return;
}

export async function publishToasterResult(result: ToasterNodeResult, context: ToasterPublishContext): Promise<void> {
    const { state, deviceId, deviceType, signal, onLoaded } = context;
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
    state.publishedNode = loadedNode;
    state.publishedResult = result;
    context.applyRuntimeFailure();
    if (state.runtimeFailureHandled) {
        return;
    }
    getAudioDeviceRuntimeSink().emitDeviceLoaded({ deviceId, deviceType });
    return;
}

export async function publishGrandBouleResult(
    result: GrandBouleNodeResult,
    context: GrandBoulePublishContext
): Promise<void> {
    const { state, deviceId, deviceType, signal, onLoaded } = context;
    if ((await waitForDeviceReady({ deviceType, result, signal })) === null) {
        return;
    }
    if (state.runtimeFailureMessage !== null) {
        result.destroy();
        return;
    }
    for (const [name, value, sampleFrame] of state.pendingParams) {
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
    state.publishedNode = loadedNode;
    state.publishedResult = result;
    context.applyRuntimeFailure();
    if (state.runtimeFailureHandled) {
        return;
    }
    getAudioDeviceRuntimeSink().emitDeviceLoaded({ deviceId, deviceType });
    return;
}

export type GlutenLoadState = {
    pendingParams: Array<[string, number]>;
    runtimeFailureMessage: string | null;
    publishedNode: BuiltinDeviceNode | null;
    publishedResult: GlutenNodeResult | null;
    runtimeFailureHandled: boolean;
};

export type GlutenPublishContext = {
    state: GlutenLoadState;
    audioContext: AudioContext;
    collaborators: WasmDeviceCreateDeps['collaborators'];
    deviceId: string;
    deviceType: string;
    signal: AbortSignal | undefined;
    onLoaded: WasmDeviceCreateDeps['onLoaded'];
    applyRuntimeFailure: () => void;
};

export type CrustLoadState = {
    pendingParams: Array<[string, number]>;
    runtimeFailureMessage: string | null;
    publishedNode: BuiltinDeviceNode | null;
    publishedResult: CrustNodeResult | null;
    runtimeFailureHandled: boolean;
};

export type CrustPublishContext = {
    state: CrustLoadState;
    audioContext: AudioContext;
    collaborators: WasmDeviceCreateDeps['collaborators'];
    deviceId: string;
    deviceType: string;
    signal: AbortSignal | undefined;
    isCurrent: (() => boolean) | undefined;
    onLoaded: WasmDeviceCreateDeps['onLoaded'];
    applyRuntimeFailure: () => void;
};

export async function publishGlutenResult(
    result: GlutenNodeResult,
    publishContext: GlutenPublishContext
): Promise<void> {
    const { state, audioContext, collaborators, deviceId, deviceType, signal, onLoaded } = publishContext;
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
    result.onMeterData((data) => {
        getAudioDeviceRuntimeSink().updateGlutenMeters(deviceId, {
            grDb: data.grDb,
            inputDb: data.inputDb,
            outputDb: data.outputDb,
            crest: data.crest,
            phaseCorr: data.phaseCorr,
            latency: data.latency,
        });
        collaborators.reportLatency(deviceId, (data.latency / audioContext.sampleRate) * 1000);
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
    state.publishedNode = loadedNode;
    state.publishedResult = result;
    publishContext.applyRuntimeFailure();
    return;
}

export async function publishCrustResult(result: CrustNodeResult, publishContext: CrustPublishContext): Promise<void> {
    const { state, audioContext, collaborators, deviceId, deviceType, signal, isCurrent, onLoaded } = publishContext;
    const readyData = await waitForDeviceReady({ deviceType, result, signal });
    if (!readyData) {
        return;
    }
    if (isCurrent?.() === false) {
        result.destroy();
        return;
    }
    if (state.runtimeFailureMessage !== null) {
        result.destroy();
        return;
    }
    // Crust's look-ahead is latency, and an unreported look-ahead
    // delay slides this device's track against every other one.
    // Report the delay the engine starts with before any parameter
    // lands, then again whenever a parameter moves it.
    const initialLatency = typeof readyData.latency === 'number' ? readyData.latency : 0;
    collaborators.reportLatency(deviceId, (initialLatency / audioContext.sampleRate) * 1000);

    for (const [name, value] of state.pendingParams) {
        result.setParam(name, value);
    }
    result.onLatencyChanged((latency) => {
        collaborators.reportLatency(deviceId, (latency / audioContext.sampleRate) * 1000);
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
    state.publishedNode = loadedNode;
    state.publishedResult = result;
    publishContext.applyRuntimeFailure();
    return;
}
