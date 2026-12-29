/**
 * A complete audio device runtime sink whose members all do nothing, for specs
 * that fill the AudioEngine's registered port with the few members they observe.
 *
 * Declared without importing the AudioEngine so `src/helpers/` stays
 * module-agnostic; the call that passes the result to the port's filler is what
 * the type checker holds to the full member list, so a member added to the port
 * fails every spec that fills it until it is added here.
 */
export function createNoopAudioDeviceRuntimeSink() {
    return {
        captureOfflineInstrument: () => async () => {},
        emitDeviceLoaded: () => {},
        emitDeviceRemoved: () => {},
        registerLevainDevice: () => Promise.resolve('failed' as const),
        unregisterLevainDevice: () => {},
        setLevainEngineReady: () => {},
        acquireCrumbsTelemetry: () => ({
            isPending: () => true,
            promote: () => true,
            isCurrent: () => true,
            publish: () => {},
            clear: () => {},
            release: () => {},
            isNativeOwned: () => false,
        }),
        acquireFermenterTelemetry: () => ({ publish: () => {}, release: () => {} }),
        updateNativeFermenterTelemetry: () => {},
        updateGlutenMeters: () => {},
        deleteGlutenMeters: () => {},
        updateCrustMeters: () => {},
        deleteCrustMeters: () => {},
        updateBacteriaMeters: () => {},
        updateGrinderTelemetry: () => {},
        registerProofDevice: () => {},
        unregisterProofDevice: () => {},
        syncProofPatch: () => {},
        updateProofMeters: () => {},
        clearProofMeters: () => {},
        updateTunerTelemetry: () => {},
        updateNativeTunerTelemetry: () => {},
        prepareOfflineInstrument: async () => {},
        projectNativeDeviceState: () => null,
        nativeModAssignments: () => null,
        nativeSampleBankKey: () => null,
        nativeBuiltinParameterName: () => null,
        acquireNativeSampleBank: () => Promise.resolve(null),
        prepareCrumbsDevice: () => Promise.resolve('failed' as const),
    };
}
