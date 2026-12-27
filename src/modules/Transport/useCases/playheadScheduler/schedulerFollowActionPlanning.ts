import { observeRecordingPassEntry } from '#/modules/Arrangement/useCases';
import { stopAllScheduled } from '#/modules/AudioEngine/useCases';

import { getTempoAtBeat, secondsBetweenBeats } from '../../models/TempoMap';
import { playheadClockRef } from '../../stores/playheadClockRef';
import { playheadWrapCountRef } from '../../stores/playheadWrapCountRef';
import { discardStaleStoredMoves } from '../scheduling/discardStaleStoredMoves';
import { forgetHeldNoteExpression } from '../scheduling/forgetHeldNoteExpression';
import { forgetHeldSynthVoices } from '../scheduling/forgetHeldSynthVoices';
import { resetMetronomeBeat } from '../scheduling/resetMetronomeBeat';

import { advanceSchedulerDiscontinuityEpoch } from './advanceSchedulerDiscontinuityEpoch';
import { beatAtSecondsFromAnchor } from './beatAtSecondsFromAnchor';
import { evaluateTickFollowActions } from './evaluateTickFollowActions';
import { getOwnedRecordingClipIds } from './getOwnedRecordingClipIds';
import { projectLoopSeamWindow } from './projectLoopSeamWindow';
import { schedulerLookAheadBeats } from './schedulerLookAheadBeats';
import { schedulerSession, stopActiveSources } from './schedulerSession';
import {
    type SchedulerPendingSeam,
    type SchedulerRuntime,
    type SchedulerTickPlanningState as PlanningState,
} from './schedulerSessionContext';
import { recordSoundedMidiSeam } from './schedulerSoundedMidiSeam';

function runFollowActions(state: PlanningState): boolean {
    const { jumpToPosition, shouldStop } = evaluateTickFollowActions({
        tracks: state.tracks,
        changes: state.completedSeam ? state.priorChanges : state.changes,
        baseTempo: state.completedSeam ? state.priorTempo : state.current.tempo,
        previousTickTime: state.previousTickTime,
        now: state.now,
        previousPosition: schedulerSession.accumulatedPosition,
        nextPosition: state.seam ? state.seam.passPosition : state.newPosition,
        priorPendingSeam: state.completedSeam ?? state.priorPendingSeam,
        lateWrap: state.lateWrap,
        loopEnd: state.current.loopEnd,
    });
    state.jumpToPosition = jumpToPosition;
    if (shouldStop) {
        schedulerSession.onStopRequested?.();
        return false;
    }
    return true;
}

function captureJumpRecordingBoundary(
    state: PlanningState,
    pending: SchedulerPendingSeam,
    jumpToPosition: number
): { boundary: { endBeat: number; nextPassStartBeat: number }; closedPasses: number } {
    let endingBeat = state.newPosition;
    if (state.seam) {
        endingBeat = state.seam.passPosition;
    } else if (state.now < pending.seamAudioTime) {
        endingBeat = beatAtSecondsFromAnchor(
            state.changes,
            pending.anchorPosition,
            state.now - pending.anchorAudioTime,
            state.current.tempo
        );
    }
    if (state.browserCapture) {
        observeRecordingPassEntry(endingBeat, state.now, false, true);
    }
    return {
        boundary: { endBeat: endingBeat, nextPassStartBeat: jumpToPosition },
        closedPasses: state.now >= pending.seamAudioTime ? 2 : 1,
    };
}

function applyJumpRelocation(runtime: SchedulerRuntime, state: PlanningState, jumpToPosition: number): void {
    runtime.loopAudioSchedule.reset();
    const pending = schedulerSession.pendingSeam;
    if (pending !== null && getOwnedRecordingClipIds().length > 0) {
        const capture = captureJumpRecordingBoundary(state, pending, jumpToPosition);
        state.capturedJumpBoundary = capture.boundary;
        // The relocation ends the pass it interrupts, after the pass the
        // superseded seam already closed when its instant has passed
        // uncounted.
        if (state.now >= pending.seamAudioTime) {
            state.completedAudioSeamsBeforeJump.push(pending);
            recordSoundedMidiSeam(state, pending, playheadWrapCountRef.current + state.supersededSoundedSeams + 1);
        }
        state.jumpClosedRecordingPasses = capture.closedPasses;
    } else if (pending !== null && state.now >= pending.seamAudioTime) {
        state.supersededSoundedSeams = 1;
    }
    state.seam = null;
    schedulerSession.pendingSeam = null;
    playheadClockRef.pendingLoopSeam = null;
    schedulerSession.lastLoopSeamAudioTime = null;
    state.newPosition = jumpToPosition;
    state.currentTempo = getTempoAtBeat(state.changes, state.newPosition, state.current.tempo);
    state.lookAheadBeats = schedulerLookAheadBeats(state.currentTempo);
    if (state.browserCapture && getOwnedRecordingClipIds().length > 0) {
        observeRecordingPassEntry(state.newPosition, state.now, true);
    }
    advanceSchedulerDiscontinuityEpoch();
    state.rackDiscontinuity = true;
    schedulerSession.lastScheduledBeat = state.newPosition;
    state.tickStartPosition = state.newPosition;
    resetMetronomeBeat(state.newPosition);
    stopAllScheduled();
    forgetHeldNoteExpression();
    forgetHeldSynthVoices();
    discardStaleStoredMoves();
    stopActiveSources(schedulerSession.activeAudioSources, runtime.ctx);
    schedulerSession.scheduledAudioClips.clear();
    schedulerSession.scheduledFrozenTracks.clear();
}

function planReenteredSeam(state: PlanningState, seamSearchStartBeat: number): void {
    const nextSeam = projectLoopSeamWindow(
        state.current,
        state.changes,
        seamSearchStartBeat,
        state.newPosition,
        state.lookAheadBeats,
        state.now
    );
    if (!nextSeam) {
        return;
    }
    const seamAudioTime = state.now + nextSeam.secondsToSeam;
    schedulerSession.pendingSeam = {
        seamAudioTime,
        destinationBeat: state.current.loopStart,
        endBeat: state.current.loopEnd,
        destinationSongSeconds: secondsBetweenBeats(state.changes, 0, state.current.loopStart, state.current.tempo),
        anchorAudioTime: state.now,
        anchorPosition: state.newPosition,
        stagedAudioClipIds: new Set<string>(),
    };
    schedulerSession.lastLoopSeamAudioTime = seamAudioTime;
    state.seam = {
        seamAudioTime,
        passPosition: state.newPosition,
        passHighWater: schedulerSession.lastScheduledBeat,
        passUpTo: state.current.loopEnd,
        wrappedUpTo: nextSeam.wrappedUpTo,
        afterLateWrap: state.lateWrapReenteredRegion && state.jumpToPosition === null,
    };
    state.newPosition = nextSeam.wrappedPositionNow;
}

export function planFollowActionRelocation(runtime: SchedulerRuntime, state: PlanningState): boolean {
    if (!runFollowActions(state)) {
        return false;
    }
    if (state.jumpToPosition !== null) {
        applyJumpRelocation(runtime, state, state.jumpToPosition);
    }
    if (state.jumpToPosition !== null || state.lateWrapReenteredRegion) {
        planReenteredSeam(state, state.jumpToPosition !== null ? state.newPosition : state.current.loopStart);
    }
    return true;
}
