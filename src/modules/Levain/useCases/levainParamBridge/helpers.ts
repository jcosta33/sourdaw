import { createLevainBridgeRegistration } from './levainBridgeRegistration';
import { createLevainParamWrites } from './levainParamWrites';
import { createLevainSampleLoads } from './levainSampleLoads';

import type { LevainBridgeDeps } from './levainBridgeRegistration';

export type { LevainBridgeDeps, LevainDevice, LevainSampleLoadOutcome } from './levainBridgeRegistration';

export function createLevainBridge(deps: LevainBridgeDeps) {
    const registration = createLevainBridgeRegistration(deps);
    const paramWrites = createLevainParamWrites(deps, registration.activeDevice);
    const sampleLoads = createLevainSampleLoads(deps, {
        activePort: registration.activePort,
        isDeviceActive: registration.isDeviceActive,
        progressObserver: registration.progressObserver,
        onBankCommitted: paramWrites.applySavedSpaceMacro,
    });
    registration.connect({
        setRuntimeParam: paramWrites.setRuntimeParam,
        applySavedMacrosToEngine: paramWrites.applySavedMacrosToEngine,
        startSampleLoad: sampleLoads.startSampleLoad,
        cancelPendingParameters: paramWrites.cancelPendingParameters,
        clearSampleLoad: sampleLoads.clearSampleLoad,
    });

    function readRegistrySizes() {
        const registrationSizes = registration.readRegistrySizes();
        const sampleLoadSizes = sampleLoads.readRegistrySizes();
        const paramWriteSizes = paramWrites.readRegistrySizes();
        return Object.freeze({
            activeDevices: registrationSizes.activeDevices,
            activePorts: registrationSizes.activePorts,
            registrationProgress: registrationSizes.registrationProgress,
            loadOperations: sampleLoadSizes.loadOperations,
            committedBanks: sampleLoadSizes.committedBanks,
            latestLoadState: sampleLoadSizes.latestLoadState,
            pendingKeysByDevice: paramWriteSizes.pendingKeysByDevice,
            pendingParamBatches: paramWriteSizes.pendingParamBatches,
        });
    }

    return {
        registerLevainDevice: registration.registerLevainDevice,
        unregisterLevainDevice: registration.unregisterLevainDevice,
        loadSamplesForInstrument: sampleLoads.startSampleLoad,
        setLevainParamWithAudio: paramWrites.setLevainParamWithAudio,
        setMacroWithAudio: paramWrites.setMacroWithAudio,
        applyMacroToEngine: paramWrites.applyMacroToEngine,
        restoreAbsentMacroToEngine: paramWrites.restoreAbsentMacroToEngine,
        setMacroPreviewActive: paramWrites.setMacroPreviewActive,
        isMacroPreviewActive: paramWrites.isMacroPreviewActive,
        sendMicParamToEngine: paramWrites.sendMicParamToEngine,
        isMasterGainQueued: paramWrites.isMasterGainQueued,
        captureRegistration: registration.captureRegistration,
        applyPatchToEngine: paramWrites.applyPatchToEngine,
        readRegistrySizes,
    };
}

export type LevainBridgeApi = ReturnType<typeof createLevainBridge>;
