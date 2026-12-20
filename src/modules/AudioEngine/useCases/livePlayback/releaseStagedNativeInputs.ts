import { logger } from '#/infra/logger/appLogger';

import { type createNativeLiveGraphBackend } from '../../repositories/nativeGraph/createNativeLiveGraphBackend';

import { claimCarriedStrips } from './claimCarriedStrips';
import { clearNativeChains } from './clearNativeChains';
import { clearPendingLiveHoldReleases } from './clearPendingLiveHoldReleases';
import { disarmNativeLiveAutomationWriter } from './disarmNativeLiveAutomationWriter';
import { disarmNativeLiveMidiWriter } from './disarmNativeLiveMidiWriter';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { stopNativeEnginePlayheadFeed } from './stopNativeEnginePlayheadFeed';
import { startNativeEngineLivenessWatch } from './watchNativeEngineLiveness';

function retainFailedInputRelease(
    backend: ReturnType<typeof createNativeLiveGraphBackend>,
    trackIds: readonly string[]
): void {
    claimCarriedStrips(new Set());
    clearPendingLiveHoldReleases();
    disarmNativeLiveAutomationWriter();
    disarmNativeLiveMidiWriter();
    stopNativeEnginePlayheadFeed();
    const previous = nativeLiveGraphSession.backend;
    const orphan = nativeLiveGraphSession.orphanedBackend;
    if (previous && previous !== backend) {
        previous.dispose();
    }
    if (orphan && orphan !== backend) {
        orphan.dispose();
    }
    nativeLiveGraphSession.backend = null;
    nativeLiveGraphSession.orphanedBackend = backend;
    const retainedTracks = new Set(nativeLiveGraphSession.inputMonitorTrackIds);
    for (const trackId of trackIds) {
        retainedTracks.add(trackId);
    }
    nativeLiveGraphSession.inputMonitorTrackIds = Array.from(retainedTracks);
    nativeLiveGraphSession.rolling = false;
    nativeLiveGraphSession.audibleCarrier = false;
    nativeLiveGraphSession.programmeCarrier = false;
    clearNativeChains();
    startNativeEngineLivenessWatch();
}

export async function releaseStagedNativeInputs(
    backend: ReturnType<typeof createNativeLiveGraphBackend>,
    trackIds: readonly string[]
): Promise<boolean> {
    if (trackIds.length === 0) {
        return true;
    }
    try {
        const result = await backend.apply({
            schemaVersion: 1,
            commands: trackIds.map((trackId) => ({ kind: 'set-track-input-monitoring', trackId, enabled: false })),
        });
        if (result.application === 'applied') {
            nativeLiveGraphSession.inputMonitorTrackIds = [];
            return true;
        }
        logger.warn(`[AudioEngine] could not release staged native inputs: ${result.reason}`);
    } catch (error) {
        logger.error(new Error('Could not release staged native inputs', { cause: error }));
    }
    retainFailedInputRelease(backend, trackIds);
    return false;
}
