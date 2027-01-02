import { type resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import { type sendNativeLiveMidiControl, type writeNativeBuiltinParameters } from '#/modules/AudioEngine/useCases';

import { readSavedLevainMacros } from '../../models/LevainMacros';
import { type LevainPatch } from '../../models/LevainPatch';
import { clearObservedSavedMacros, recordObservedSavedMacros } from '../../stores/levainObservedSavedMacros';
import { defaultLevainState, levainStore, type setLoadedMicPositions } from '../../stores/levainStore';
import { type autoLoadLevainSamples } from '../autoLoadSamples';
import { findProjectLevainDevice } from '../findProjectLevainDevice';
import { hydrateLevainStateFromProject } from '../hydrateLevainStateFromProject';
import { type levainParameterPersistencePort } from '../levainParameterPersistencePort';
import { projectLevainPatchToEngineParameters } from '../projectLevainPatchToEngineParameters';

export type LevainDevice = {
    setParam: (name: string, value: number) => void;
    handleCc: (cc: number, value: number) => void;
};

export type LevainSampleLoadOutcome = 'ready' | 'failed' | 'cancelled';

export type LevainBridgeDeps = {
    persistDeviceParam: typeof levainParameterPersistencePort.write;
    autoLoadLevainSamples: typeof autoLoadLevainSamples;
    /**
     * The panel's loaded-bank readout. `loadSamplesForInstrument` is the only
     * caller — see its own comment for why the shared `autoLoadLevainSamples`
     * loader must not write this itself.
     */
    setLoadedMicPositions: typeof setLoadedMicPositions;
    resolveEligibleDeviceWriteTarget: typeof resolveEligibleDeviceWriteTarget;
    /**
     * The native session's door for values already spelled in the engine's own
     * vocabulary, which is exactly what this bridge holds.
     */
    writeNativeBuiltinParameters: typeof writeNativeBuiltinParameters;
    /**
     * The native session's door for a live controller message.
     *
     * A continuous controller is not a device parameter, so it cannot travel
     * the parameter door above: the instrument reads it through its own
     * controller surface, and this is the route that reaches it on a natively
     * carried strip.
     */
    sendNativeLiveMidiControl: typeof sendNativeLiveMidiControl;
};

/**
 * The strip and device one write addresses.
 *
 * The track id is not decoration: the native door is addressed by strip, and
 * `resolveEligibleDeviceWriteTarget` is already the one place that answers
 * which strip owns a device — so a write carries the resolution it was
 * admitted by rather than resolving the owner a second time.
 */
export type LevainWriteTarget = { trackId: string; deviceId: string };

export type RegistrationProgressObserver = {
    port: MessagePort;
    report: (epoch: number, progress: number | { type: 'activity' }) => void;
};

type LevainRegistrationOperations = {
    setRuntimeParam: (target: LevainWriteTarget, rustKey: string, value: number) => void;
    applySavedMacrosToEngine: (
        target: LevainWriteTarget,
        patch: LevainPatch,
        savedParameters: Readonly<Record<string, number>>
    ) => void;
    startSampleLoad: (deviceId: string, instrumentId: string) => Promise<LevainSampleLoadOutcome>;
    cancelPendingParameters: (deviceId: string) => void;
    clearSampleLoad: (deviceId: string) => void;
};

type LevainRegistrationState = {
    deps: LevainBridgeDeps;
    activeDevices: Map<string, LevainDevice>;
    activePorts: Map<string, MessagePort>;
    registrationProgress: Map<string, RegistrationProgressObserver>;
    operations?: LevainRegistrationOperations;
};

function requireOperations(state: LevainRegistrationState): LevainRegistrationOperations {
    if (!state.operations) {
        throw new Error('Levain bridge registration operations were not connected');
    }
    return state.operations;
}

function captureRegistration(state: LevainRegistrationState, deviceId: string): () => boolean {
    const device = state.activeDevices.get(deviceId);
    const port = state.activePorts.get(deviceId);
    return () =>
        device !== undefined &&
        state.activeDevices.get(deviceId) === device &&
        state.activePorts.get(deviceId) === port;
}

type RegisterLevainDeviceRequest = {
    deviceId: string;
    device: LevainDevice;
    port?: MessagePort;
    onProgress?: (epoch: number, progress: number | { type: 'activity' }) => void;
};

type InitializeRegisteredPortInput = {
    deviceId: string;
    port: MessagePort;
    target: LevainWriteTarget;
    observer: RegistrationProgressObserver | undefined;
    bridgeOperations: LevainRegistrationOperations;
};

function initializeRegisteredLevainPort(
    state: LevainRegistrationState,
    { deviceId, port, target, observer, bridgeOperations }: InitializeRegisteredPortInput
): Promise<LevainSampleLoadOutcome> {
    state.activePorts.set(deviceId, port);
    if (observer) {
        state.registrationProgress.set(deviceId, observer);
    } else {
        state.registrationProgress.delete(deviceId);
    }
    // Seed a store entry on first registration so newly-added devices get
    // their instrument's samples loaded — without this the worklet has no
    // zones and produces silence until the user opens the panel and changes
    // presets.
    //
    // Project truth first, module default only for a device that has never
    // been pointed at an instrument. A reload wipes this store, so reading
    // the default here unconditionally is what made every saved Levain track
    // come back as violin-1.
    const instances = levainStore.value ?? {};
    const storeState = instances[deviceId] ?? hydrateLevainStateFromProject(deviceId) ?? defaultLevainState;
    if (!instances[deviceId]) {
        levainStore.set({ ...instances, [deviceId]: storeState });
    }

    for (const parameter of projectLevainPatchToEngineParameters(storeState.patch)) {
        bridgeOperations.setRuntimeParam(target, parameter.name, parameter.value);
    }
    const savedParameters = findProjectLevainDevice(deviceId)?.parameterValues ?? {};
    recordObservedSavedMacros(deviceId, readSavedLevainMacros(savedParameters));
    bridgeOperations.applySavedMacrosToEngine(target, storeState.patch, savedParameters);
    return bridgeOperations.startSampleLoad(deviceId, storeState.patch.instrumentId);
}

function registerLevainDevice(
    state: LevainRegistrationState,
    { deviceId, device, port, onProgress }: RegisterLevainDeviceRequest
): Promise<LevainSampleLoadOutcome> {
    const target = state.deps.resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return Promise.resolve('cancelled');
    }

    const bridgeOperations = requireOperations(state);
    state.activeDevices.set(deviceId, device);
    const observer = onProgress && port ? { port, report: onProgress } : undefined;
    let contentSettlement: Promise<LevainSampleLoadOutcome> = Promise.resolve('failed');
    if (port) {
        contentSettlement = initializeRegisteredLevainPort(state, {
            deviceId,
            port,
            target,
            observer,
            bridgeOperations,
        });
    }
    return contentSettlement.finally(() => {
        if (state.registrationProgress.get(deviceId) === observer) {
            state.registrationProgress.delete(deviceId);
        }
    });
}

function unregisterLevainDevice(state: LevainRegistrationState, deviceId: string, port: MessagePort): void {
    if (state.activePorts.get(deviceId) !== port) {
        return;
    }
    const bridgeOperations = requireOperations(state);
    state.activeDevices.delete(deviceId);
    state.activePorts.delete(deviceId);
    state.registrationProgress.delete(deviceId);
    // Cancel any in-flight sample load so it can't write back to a store
    // entry we're about to delete (the store mutators also no-op on a
    // missing device, but cancelling avoids the wasted decode work).
    bridgeOperations.clearSampleLoad(deviceId);

    // Cancel this device's pending rAF batches by their deterministic keys.
    // The `activeDevices` miss already guards `device.setParam`, but
    // `persistDeviceParam` in `flushParam` is unconditional — a batch scheduled
    // before teardown would otherwise persist a stale param to project truth
    // for a device that no longer exists.
    bridgeOperations.cancelPendingParameters(deviceId);
    clearObservedSavedMacros(deviceId);

    const storeState = levainStore.value;
    if (storeState && storeState[deviceId]) {
        const next = Object.assign({}, storeState);
        delete next[deviceId];
        levainStore.set(next);
    }
}

/**
 * Owns the live device/port registry. A registration is identified by its
 * worklet port, not by the device id alone: the engine can build a newer node
 * under the same id (a stale load rejected after its successor registered, or
 * an older node torn down late), and that node's teardown must not release the
 * newer node's records, its in-flight load, or its store entry.
 */
export function createLevainBridgeRegistration(deps: LevainBridgeDeps) {
    const state: LevainRegistrationState = {
        deps,
        activeDevices: new Map(),
        activePorts: new Map(),
        registrationProgress: new Map(),
    };

    return {
        activeDevice: (deviceId: string) => state.activeDevices.get(deviceId),
        activePort: (deviceId: string) => state.activePorts.get(deviceId),
        progressObserver: (deviceId: string) => state.registrationProgress.get(deviceId),
        isDeviceActive: (deviceId: string) => state.activeDevices.has(deviceId),
        captureRegistration: (deviceId: string) => captureRegistration(state, deviceId),
        connect: (operations: LevainRegistrationOperations) => {
            state.operations = operations;
        },
        registerLevainDevice: (
            deviceId: string,
            device: LevainDevice,
            port?: MessagePort,
            onProgress?: (epoch: number, progress: number | { type: 'activity' }) => void
        ) => registerLevainDevice(state, { deviceId, device, port, onProgress }),
        unregisterLevainDevice: (deviceId: string, port: MessagePort) => unregisterLevainDevice(state, deviceId, port),
        readRegistrySizes: () =>
            Object.freeze({
                activeDevices: state.activeDevices.size,
                activePorts: state.activePorts.size,
                registrationProgress: state.registrationProgress.size,
            }),
    };
}
