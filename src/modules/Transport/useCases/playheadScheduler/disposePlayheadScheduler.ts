import { getAudioContext } from '#/modules/AudioEngine/useCases';
import { clearAppliedModulationValues } from '#/modules/Automation/useCases';

import { forgetStoredControllerEngagements } from '../../services/storedControllerEngagement';
import { playheadClockRef, releasePlayheadClockHold } from '../../stores/playheadClockRef';
import { soundedLoopSeamRef } from '../../stores/soundedLoopSeamRef';
import { clearAppliedAutomationBases } from '../scheduling/applyAutomation/appliedAutomationBases';
import { disposeAudioClipScheduling } from '../scheduling/disposeAudioClipScheduling';
import { forgetHeldNoteExpression } from '../scheduling/forgetHeldNoteExpression';
import { forgetHeldSynthVoices } from '../scheduling/forgetHeldSynthVoices';
import { resetMetronomeBeat } from '../scheduling/resetMetronomeBeat';

import { advanceSchedulerDiscontinuityEpoch } from './advanceSchedulerDiscontinuityEpoch';
import { initialEmissionRetirements } from './initialEmissionRetirements';
import { punchAudioPrearm } from './prearmPunchAudioInputs';
import { schedulerSession, stopActiveSources } from './schedulerSession';

/**
 * Tear down all process-lifetime scheduler state. `schedulerSession` and the
 * GainNode pool are module-level holders that otherwise survive an HMR reload
 * or a project switch — the old `tick` worker keeps running against stale
 * closures, the dedup Sets keep clips suppressed, and the pool keeps GainNodes
 * wired into a discarded AudioContext alive. Disposing terminates the worker,
 * stops active sources, clears every dedup Set, drops the stop callback, and
 * resets the change-detection signatures so a fresh session starts clean.
 *
 * A Vite HMR dispose hook in the scheduler's entry module invokes this, so a
 * hot reload of any scheduler module actually triggers teardown.
 */
export function disposePlayheadScheduler(): void {
    schedulerSession.automaticPunch?.dispose();
    schedulerSession.automaticPunch = null;
    releasePlayheadClockHold(schedulerSession.generation);
    schedulerSession.generation += 1;
    punchAudioPrearm.clear();
    clearAppliedAutomationBases();
    clearAppliedModulationValues();
    schedulerSession.loopAudioSchedule?.reset();
    schedulerSession.loopAudioSchedule = null;
    advanceSchedulerDiscontinuityEpoch();
    if (schedulerSession.worker) {
        schedulerSession.worker.postMessage({ type: 'stop' });
        schedulerSession.worker.terminate();
        schedulerSession.worker = null;
    }
    try {
        const ctx = getAudioContext();
        stopActiveSources(schedulerSession.activeAudioSources, ctx);
    } catch {
        // AudioContext may already be gone on teardown; still drop the references.
        schedulerSession.activeAudioSources.length = 0;
        schedulerSession.pendingFences.length = 0;
    }
    schedulerSession.lastTickTime = 0;
    schedulerSession.accumulatedPosition = 0;
    playheadClockRef.beat = 0;
    playheadClockRef.audioTimeSeconds = 0;
    schedulerSession.browserPreviewClock = null;
    playheadClockRef.pendingLoopSeam = null;
    soundedLoopSeamRef.current = null;
    schedulerSession.lastScheduledBeat = -1;
    schedulerSession.punchRecordingActive = false;
    schedulerSession.tickInFlight = false;
    schedulerSession.clearScheduledAudioClips();
    schedulerSession.scheduledFrozenTracks.clear();
    schedulerSession.onStopRequested = null;
    schedulerSession.lastTempoMapChanges = null;
    schedulerSession.lastLoopSignature = '';
    schedulerSession.pendingSeam = null;
    schedulerSession.observeNativeRecordingClock = null;
    initialEmissionRetirements.forget();
    resetMetronomeBeat(0);
    // The graph the engagements were pressed on is being discarded with the
    // session, so there is nothing left to release them on.
    forgetStoredControllerEngagements();
    forgetHeldNoteExpression();
    forgetHeldSynthVoices();
    disposeAudioClipScheduling();
}
