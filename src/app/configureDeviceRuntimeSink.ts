import {
    configureAudioDeviceRuntimeSink,
    isNativeDeviceTelemetryOwned,
    isTunerTelemetryNativelyOwned,
} from '#/modules/AudioEngine/useCases';
import { updateBacteriaMeters } from '#/modules/Bacteria/stores';
import { acquireCrumbsTelemetry, prepareCrumbsEngine } from '#/modules/Crumbs/useCases';
import { updateCrustMeters, deleteCrustMeters } from '#/modules/Crust/stores';
import { acquireFermenterTelemetry, updateNativeFermenterTelemetry } from '#/modules/Fermenter/stores';
import { updateGlutenMeters, deleteGlutenMeters } from '#/modules/Gluten/stores';
import { updateGrinderTelemetry } from '#/modules/Grinder/stores';
import { setEngineReady } from '#/modules/Levain/stores';
import { registerLevainDevice, unregisterLevainDevice } from '#/modules/Levain/useCases';
import { clearProofMeters, updateProofMeters } from '#/modules/Proof/stores';
import { registerProofDevice, unregisterProofDevice, syncFullPatch } from '#/modules/Proof/useCases';
import { updateTunerTelemetry } from '#/modules/Tuner/stores';

import { nativeBuiltinParameterName } from './nativeBuiltinParameterNames';
import { nativeModAssignments } from './nativeModAssignments';
import { acquireNativeSampleBank, nativeSampleBankKey } from './nativeSampleBanks';
import { prepareOfflineDeviceSetup, captureOfflineDeviceSetup } from './prepareOfflineDeviceSetup';
import { projectNativeDeviceState } from './projectNativeDeviceState';
import { eventBus } from './registerDependencies';

/**
 * Fills AudioEngine's device runtime sink. The sink throws when read unfilled, and App can
 * render before bootstrap runs, so `main.tsx` calls this before the first App render and
 * bootstrap calls it again; each call installs the same implementations.
 */
export function configureDeviceRuntimeSink(): void {
    configureAudioDeviceRuntimeSink({
        emitDeviceLoaded: (payload) => {
            void eventBus.emit('audioDevice.loaded', payload);
        },
        emitDeviceRemoved: (payload) => {
            void eventBus.emit('audioDevice.removed', payload);
        },
        registerLevainDevice: ({ deviceId, device, port, onProgress }) => {
            return registerLevainDevice(deviceId, device, port, onProgress);
        },
        unregisterLevainDevice,
        setLevainEngineReady: ({ deviceId, isReady }) => {
            setEngineReady(deviceId, isReady);
        },
        // The offline render builds device nodes through a different registry than
        // live playback, so nothing here ran for an export and Levain bounced
        // silence. Dispatch stays in the composition root; each module owns what its
        // own device needs. See `prepareOfflineDeviceSetup`.
        prepareOfflineInstrument: prepareOfflineDeviceSetup,
        captureOfflineInstrument: (device, source) => {
            const captured = captureOfflineDeviceSetup(device, source);
            const deviceId = device.id;
            const deviceType = device.type;
            return ({ port, applyPatch, signal }) =>
                prepareOfflineDeviceSetup({ deviceId, deviceType, captured, port, applyPatch, signal });
        },
        // The live/offline-via-native mirror of the row above: a device's
        // `deviceState` never crosses the wire to the native engine, so this is
        // where its kit (or any state a `parameterValues` table cannot carry)
        // gets folded into the record `projectDeviceForNativeBody` sends. See
        // `projectNativeDeviceState`.
        projectNativeDeviceState,
        // The modulation-assignment mirror of the row above: Bacteria's routing
        // table also never crosses the wire on its own, so this is where it gets
        // folded into the record `projectDeviceForNativeBody` sends, at build and
        // on every edit alike. See `nativeModAssignments`.
        nativeModAssignments,
        // The bank door beside the row above. One body is built from staged
        // material rather than from its record, so the same opaque state that is
        // projected into `parameterValues` also names the bank the engine must
        // already hold; the graph backends stage it before the batch that maps the
        // device. See `nativeSampleBanks`.
        nativeSampleBankKey,
        acquireNativeSampleBank,
        // And the vocabulary that staged body answers to. A module writing to the
        // engine directly imports AudioEngine, so AudioEngine asks here for its
        // parameter names rather than importing it back. See
        // `nativeBuiltinParameterNames`.
        nativeBuiltinParameterName,
        // The live registry's Crumbs descriptor calls this, and the offline chain
        // reaches the same use case through the `builtin-crumbs` row of
        // `OFFLINE_DEVICE_HYDRATION`. One shared call is what stops the two
        // registries from configuring two differently loaded engines.
        prepareCrumbsDevice: (input) => prepareCrumbsEngine(input),
        acquireCrumbsTelemetry: (deviceId) => ({
            ...acquireCrumbsTelemetry(deviceId),
            isNativeOwned: () => isNativeDeviceTelemetryOwned(deviceId),
        }),
        acquireFermenterTelemetry,
        // The store is where the Web Audio lease and the native transport poll
        // meet: a native reading wins for its device while present, and the
        // web lease's latest reading is kept underneath so a native clear
        // reveals it without a gap.
        updateNativeFermenterTelemetry,
        updateGlutenMeters,
        deleteGlutenMeters,
        // Crust's patch and meter stores are per-device maps (#3672): the engine
        // registry emits each frame with its device id, and a second Crust instance
        // ticking must not move the first one's readout. The device id travels
        // through; the store scopes every write to that slice.
        updateCrustMeters: (deviceId, meters) => {
            updateCrustMeters(deviceId, {
                grDb: meters.grDb,
                inputDb: meters.inputDb,
                outputDb: meters.outputDb,
                lufsIntegrated: meters.lufsIntegrated,
                lufsShortTerm: meters.lufsShortTerm,
                lufsMomentary: meters.lufsMomentary,
                lra: meters.lra,
                truepeakMax: meters.truepeakMax,
                truepeakExceeded: meters.truepeakExceeded,
            });
        },
        deleteCrustMeters: (deviceId) => {
            deleteCrustMeters(deviceId);
        },
        updateBacteriaMeters: (deviceId, meters) => {
            updateBacteriaMeters(deviceId, meters.inputDb, meters.outputDb, meters.bandLevels, meters.latency);
        },
        updateGrinderTelemetry,
        registerProofDevice,
        unregisterProofDevice,
        syncProofPatch: syncFullPatch,
        updateProofMeters,
        clearProofMeters,
        // The Tuner is the one device two analysers can report for at once: the
        // native body publishes on the transport poll and the Web Audio twin's
        // worklet posts from a graph that goes on running behind a shadowed
        // carrier. Both reach one store, so the arbitration belongs here, where
        // both producers are visible — neither can see the other.
        //
        // The native reading wins for a device the session is carrying and
        // sounding, and only there: everywhere else the web twin is what the
        // musician hears, so its reading is the true one and the native map's
        // entry for that device is stale or silent.
        updateTunerTelemetry: (deviceId, telemetry) => {
            if (isTunerTelemetryNativelyOwned(deviceId)) {
                return;
            }
            updateTunerTelemetry(deviceId, telemetry);
        },
        // No predicate on this side: `publishNativeTunerTelemetry` already
        // filtered the poll's map by that same answer, so a reading reaching here
        // is one this session owns.
        updateNativeTunerTelemetry: updateTunerTelemetry,
    });
}
