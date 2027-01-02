import { logger } from '#/infra/logger/appLogger';

import { captureNativeClapAuxReturnRecordingRelease } from '../../stores/nativeClapAuxReturnStatusStore';
import { defaultNativeEngineRearmState, nativeEngineRearmStore } from '../../stores/nativeEngineRearmStore';

import { claimCarriedStrips } from './claimCarriedStrips';
import { clearNativeChains } from './clearNativeChains';
import { clearPendingLiveHoldReleases } from './clearPendingLiveHoldReleases';
import { disarmNativeLiveAutomationWriter } from './disarmNativeLiveAutomationWriter';
import { disarmNativeLiveMidiWriter } from './disarmNativeLiveMidiWriter';
import { engineAttachmentTracking } from './engineAttachmentTracking';
import { invalidateNativeAuditionMonitoring } from './invalidateNativeAuditionMonitoring';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { stopNativeEngineLivenessWatch } from './stopNativeEngineLivenessWatch';
import { stopNativeEnginePlayheadFeed } from './stopNativeEnginePlayheadFeed';

function resetSessionAfterEngineRetirement(): void {
    const releaseClapRecording = captureNativeClapAuxReturnRecordingRelease();
    invalidateNativeAuditionMonitoring(false);
    stopNativeEngineLivenessWatch();
    stopNativeEnginePlayheadFeed();
    disarmNativeLiveAutomationWriter();
    disarmNativeLiveMidiWriter();
    claimCarriedStrips(new Set());
    clearPendingLiveHoldReleases();

    nativeLiveGraphSession.backend?.dispose();
    nativeLiveGraphSession.backend = null;
    nativeLiveGraphSession.orphanedBackend?.dispose();
    nativeLiveGraphSession.orphanedBackend = null;

    nativeLiveGraphSession.rolling = false;
    nativeLiveGraphSession.rearmClaimed = false;
    nativeLiveGraphSession.audibleCarrier = false;
    nativeLiveGraphSession.programmeCarrier = false;
    nativeLiveGraphSession.inputMonitorTrackIds = [];
    nativeLiveGraphSession.captureAdmissions = [];
    nativeLiveGraphSession.clipProgrammeSource = null;
    nativeLiveGraphSession.loopRegion = null;
    nativeLiveGraphSession.loopEnabled = false;
    nativeLiveGraphSession.loopProjection = 'unqualified';
    nativeLiveGraphSession.preparedLoopHold = false;
    nativeLiveGraphSession.loopFence = null;
    clearNativeChains();
    releaseClapRecording?.();

    try {
        engineAttachmentTracking.read('teardownNativeSessionAfterReconfigure').retractEveryAttachment();
    } catch (error) {
        logger.warn(`Skipping attachment retraction during reconfigure teardown: ${String(error)}`);
    }
}

/**
 * Tear down any live or orphaned native graph session after an applied audio-device,
 * buffer, or sample-rate reconfiguration retired the running engine, commit/forget
 * retired plugins via `onRetiredPlugins`, and offer a session re-arm if playback was rolling.
 */
export function teardownNativeSessionAfterReconfigure(onRetiredPlugins: () => void): void {
    const wasRolling = nativeLiveGraphSession.rolling;
    resetSessionAfterEngineRetirement();
    onRetiredPlugins();

    if (wasRolling && nativeLiveGraphSession.startsPending === 0) {
        nativeEngineRearmStore.update((state) => ({
            offers: (state ?? defaultNativeEngineRearmState).offers + 1,
        }));
    }
}
