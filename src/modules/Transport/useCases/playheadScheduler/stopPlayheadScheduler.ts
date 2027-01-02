import { logger } from '#/infra/logger/appLogger';
import {
    stopAllScheduled,
    stopAudioRecording,
    getAudioContext,
    cancelTrackAutomationRamps,
} from '#/modules/AudioEngine/useCases';
import { clearAppliedModulationValues, stopAutomationRecording } from '#/modules/Automation/useCases';

import { captureGestureBeat } from '../../stores/captureGestureBeat';
import { playheadClockRef, releasePlayheadClockHold } from '../../stores/playheadClockRef';
import { playheadPositionRef } from '../../stores/playheadPositionRef';
import { soundedLoopSeamRef } from '../../stores/soundedLoopSeamRef';
import { clearAppliedAutomationBases } from '../scheduling/applyAutomation/appliedAutomationBases';
import { forgetHeldNoteExpression } from '../scheduling/forgetHeldNoteExpression';
import { forgetHeldSynthVoices } from '../scheduling/forgetHeldSynthVoices';
import { releaseStoredControllers } from '../scheduling/releaseStoredControllers';
import { resetMetronomeBeat } from '../scheduling/resetMetronomeBeat';
import { captureManualRecordingEnd } from '../transportControls/captureManualRecordingEnd';
import { finalizeAutomaticRecording } from '../transportControls/finalizeAutomaticRecording';
import { manualClosingBeat } from '../transportControls/manualClosingBeat';

import { punchAudioPrearm } from './prearmPunchAudioInputs';
import { schedulerSession, stopActiveSources } from './schedulerSession';

export function stopPlayheadScheduler(): void {
    // The transport boundary the recorded automation pass must be committed
    // through: where the audible transport actually stands at this stop. Read
    // BEFORE any teardown resets the clock — every caller (stop, pause, seek)
    // reaches here while the position is still live, and each of them assigns
    // the next position only after this returns.
    const boundaryBeat = captureGestureBeat();
    const ending = schedulerSession.punchRecordingActive ? captureManualRecordingEnd()?.ending : undefined;
    const punch = schedulerSession.automaticPunch;
    schedulerSession.automaticPunch = null;
    releasePlayheadClockHold(schedulerSession.generation);
    schedulerSession.generation += 1;
    punchAudioPrearm.clear();
    schedulerSession.observeTempoPreviewClock?.();
    clearAppliedAutomationBases();
    clearAppliedModulationValues();
    schedulerSession.loopAudioSchedule?.reset();
    schedulerSession.loopAudioSchedule = null;
    stopAutomationRecording(boundaryBeat);
    if (schedulerSession.worker) {
        schedulerSession.worker.postMessage({ type: 'stop' });
        schedulerSession.worker.terminate();
        schedulerSession.worker = null;
    }
    if (schedulerSession.punchRecordingActive) {
        Promise.resolve(stopAudioRecording()).catch((error: unknown) => {
            logger.error(new Error('Scheduler recording teardown failed', { cause: error }));
        });
        // Close the punched take at the live playhead. Every caller reaches this
        // before it rewrites the position: `pausePlayback` has already copied the
        // ref into the store (so the two agree), while `stopPlayback` and
        // `executePlayheadSeek` only assign the new position *after* this call —
        // so the store still holds the beat playback started at, and the ref is
        // the one value that is correct on all three paths.
        finalizeAutomaticRecording(manualClosingBeat(ending) ?? playheadPositionRef.current, ending);
        schedulerSession.punchRecordingActive = false;
    }
    punch?.dispose();
    schedulerSession.lastTickTime = 0;
    schedulerSession.accumulatedPosition = 0;
    playheadClockRef.beat = 0;
    playheadClockRef.audioTimeSeconds = 0;
    schedulerSession.browserPreviewClock = null;
    playheadClockRef.pendingLoopSeam = null;
    soundedLoopSeamRef.current = null;
    schedulerSession.lastScheduledBeat = -1;
    schedulerSession.tickInFlight = false;
    schedulerSession.pendingSeam = null;
    schedulerSession.observeNativeRecordingClock = null;
    resetMetronomeBeat(0);
    schedulerSession.clearScheduledAudioClips();
    schedulerSession.scheduledFrozenTracks.clear();
    const ctx = getAudioContext();
    stopActiveSources(schedulerSession.activeAudioSources, ctx);
    stopAllScheduled();
    // A pedal stored playback pressed is held state the engine keeps through the
    // stop and the all-notes-off above, so it is released here for the stop, the
    // pause and the locate that all tear the scheduler down through this one door.
    releaseStoredControllers();
    // The notes whose later expression changes were parked are over, and a new playback starts none of them.
    forgetHeldNoteExpression();
    forgetHeldSynthVoices();
    // RT-5: hold each track's fader gain/pan and drop pending automation ramps
    // so a ramp scheduled toward a compensated future time cannot land after
    // playback has stopped (the AudioParam analog of stopActiveSources).
    cancelTrackAutomationRamps();
}
