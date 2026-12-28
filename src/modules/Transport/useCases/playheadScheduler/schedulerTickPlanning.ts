import { trackStore } from '#/modules/Arrangement/stores';
import { observeRecordingPassEntry } from '#/modules/Arrangement/useCases';
import { stopAllScheduled } from '#/modules/AudioEngine/useCases';

import { getTempoAtBeat, secondsBetweenBeats } from '../../models/TempoMap';
import { playheadClockRef } from '../../stores/playheadClockRef';
import { playheadWrapCountRef } from '../../stores/playheadWrapCountRef';
import { tempoMapStore, type TempoChange } from '../../stores/tempoMapStore';
import { transportStore } from '../../stores/transportStore';
import { discardStaleStoredMoves } from '../scheduling/discardStaleStoredMoves';
import { forgetHeldNoteExpression } from '../scheduling/forgetHeldNoteExpression';
import { forgetHeldSynthVoices } from '../scheduling/forgetHeldSynthVoices';
import { metronomeSchedulingState } from '../scheduling/metronomeSchedulingState';
import { resetMetronomeBeat } from '../scheduling/resetMetronomeBeat';
import { recordingLifecycle } from '../transportControls/recordingLifecycle';

import { advancePreviewRelocationEpoch } from './advancePreviewRelocationEpoch';
import { advanceSchedulerDiscontinuityEpoch } from './advanceSchedulerDiscontinuityEpoch';
import { beatAtSecondsFromAnchor } from './beatAtSecondsFromAnchor';
import { getOwnedRecordingClipIds } from './getOwnedRecordingClipIds';
import { loopSignatureOf } from './loopSignatureOf';
import { projectLoopSeamWindow, SCHEDULE_AHEAD_SECONDS } from './projectLoopSeamWindow';
import { readNativeEngineCursorBeats } from './readNativeEngineCursorBeats';
import { planFollowActionRelocation } from './schedulerFollowActionPlanning';
import { schedulerLookAheadBeats } from './schedulerLookAheadBeats';
import { schedulerSession, stopActiveSources } from './schedulerSession';
import {
    type SchedulerPendingSeam,
    type SchedulerRuntime,
    type SchedulerTickContext,
    type SchedulerTickPlanningState as PlanningState,
} from './schedulerSessionContext';
import { recordSoundedMidiSeam } from './schedulerSoundedMidiSeam';
import { stageUnstagedSeamAudioTakes } from './stageUnstagedSeamAudioTakes';

function positiveModulo(value: number, divisor: number): number {
    return ((value % divisor) + divisor) % divisor;
}

function haveSameTempoChanges(left: readonly TempoChange[], right: readonly TempoChange[]): boolean {
    if (left.length !== right.length) {
        return false;
    }
    for (let index = 0; index < left.length; index++) {
        const previous = left[index];
        const current = right[index];
        if (
            !previous ||
            !current ||
            previous.id !== current.id ||
            previous.beat !== current.beat ||
            previous.tempo !== current.tempo ||
            previous.curve !== current.curve
        ) {
            return false;
        }
    }
    return true;
}

/**
 * How far behind the live position the MIDI high-water mark is rewound when a
 * window has to be re-emitted. The normal gate is the half-open interval
 * `[lastScheduledBeat, scheduleUpTo)`. Rewinding by this amount also re-opens
 * notes infinitesimally before the live position after their scheduled voices
 * have been stopped.
 *
 * Only the tempo/loop-edit re-emit uses it. The loop-wrap and follow-action
 * paths are relocations, not re-emissions: they anchor on the destination beat
 * itself (`loopStart`, `jumpToPosition`) because the gate is already inclusive
 * there, and an extra nudge below would emit the destination twice.
 */
const REEMIT_EPSILON_BEATS = 0.0001;

function observeSoundedSeamCapture(
    browserCapture: boolean,
    soundedSeam: SchedulerPendingSeam | null,
    now: number
): void {
    if (browserCapture && soundedSeam && now >= soundedSeam.seamAudioTime) {
        recordingLifecycle.observeCaptureClock(
            soundedSeam.destinationBeat,
            soundedSeam.seamAudioTime,
            true,
            undefined,
            soundedSeam.destinationSongSeconds
        );
    }
}

function readPlanningPosition(
    runtime: SchedulerRuntime,
    initial: boolean
): { current: NonNullable<typeof transportStore.value>; now: number } | null {
    if (!runtime.cancellation.isCurrent()) {
        return null;
    }
    const current = transportStore.value;
    if (!current?.isPlaying) {
        return null;
    }
    const now = runtime.ctx.currentTime;
    if (!initial) {
        const anchor = runtime.initialSchedulingAnchor;
        if (anchor !== undefined && now < anchor) {
            return null;
        }
    }
    return { current, now };
}

function createPlanningState(runtime: SchedulerRuntime, initial: boolean): PlanningState | null {
    const { readCapture } = runtime;
    const position = readPlanningPosition(runtime, initial);
    if (position === null) {
        return null;
    }
    const { current, now } = position;
    schedulerSession.observeTempoPreviewClock?.();
    const nativeCaptureBeat = readNativeEngineCursorBeats();
    const captureRead = readCapture();
    const browserCapture = captureRead.carrier === 'browser';
    const soundedSeam = schedulerSession.pendingSeam;
    observeSoundedSeamCapture(browserCapture, soundedSeam, now);
    const priorTempo = runtime.previousTempo;
    runtime.previousTempo = current.tempo;
    const priorChanges = schedulerSession.lastTempoMapChanges ?? [];
    const previousTickTime = schedulerSession.lastTickTime;
    const deltaSec = initial ? 0 : Math.max(0, now - schedulerSession.lastTickTime);
    schedulerSession.lastTickTime = now;
    const liveChanges = tempoMapStore.value?.changes ?? null;
    const changes = liveChanges ?? [];
    return {
        schedulerGeneration: runtime.schedulerGeneration,
        initial,
        current,
        now,
        nativeCaptureBeat,
        captureRead,
        browserCapture,
        changes,
        liveChanges,
        currentTempo: 0,
        newPosition: 0,
        tickStartPosition: 0,
        dyingTickStartPosition: 0,
        lookAheadBeats: 0,
        seam: null,
        publishedBeat: 0,
        lateWrap: false,
        lateWrapSeamAudioTime: null,
        lateWrapSeams: 1,
        lateWrapPassSeconds: 0,
        editPassEndBeat: undefined,
        capturedEditBoundary: null,
        capturedJumpBoundary: null,
        jumpToPosition: null,
        reemitAfterEdit: false,
        skipsStalledSpan: false,
        unfrozeMidiMedia: false,
        changedMidiMediaTrackIds: new Set<string>(),
        rackDiscontinuity: false,
        supersededSoundedSeams: 0,
        jumpClosedRecordingPasses: 0,
        openedRecording: false,
        soundedMidiSeams: [],
        completedAudioSeamsBeforeJump: [],
        completedSeam: null,
        completedPendingSeam: false,
        completedPendingSeamEntry: null,
        priorTempo,
        priorChanges,
        previousTickTime,
        deltaSec,
        soundedSeam,
        tempoMapChanged: false,
        loopChanged: false,
        baseTempoChanged: false,
        loopSignature: '',
        lateWrapReenteredRegion: false,
        soundedSeamBeat: null,
        loopEditRetiredSeam: false,
        priorPendingSeam: null,
        tracks: [],
    };
}

function classifyTickChange(state: PlanningState): void {
    const loopSignature = loopSignatureOf(state.current);
    state.tempoMapChanged =
        schedulerSession.lastTempoMapChanges !== state.liveChanges &&
        !haveSameTempoChanges(state.priorChanges, state.changes);
    schedulerSession.lastTempoMapChanges = state.liveChanges;
    state.loopChanged = schedulerSession.lastLoopSignature !== loopSignature;
    state.baseTempoChanged = state.current.tempo !== state.priorTempo && state.changes.length === 0;
    state.loopSignature = loopSignature;
}

function adoptEditedTempo(state: PlanningState): void {
    // Pending input adopts the effective epoch and its tempo snapshot.
    const epochBeat = state.soundedSeamBeat ?? playheadClockRef.beat;
    if (state.browserCapture) {
        recordingLifecycle.observeCaptureClock(
            epochBeat,
            state.soundedSeamBeat === null ? playheadClockRef.audioTimeSeconds : state.now,
            true,
            state.now,
            secondsBetweenBeats(state.changes, 0, epochBeat, state.current.tempo),
            undefined,
            undefined,
            undefined,
            { changes: structuredClone(state.changes), defaultTempo: state.current.tempo }
        );
    }
}

function completedSeamReanchor(state: PlanningState, completedSeam: SchedulerPendingSeam, adoptionBeat: number): void {
    state.completedSeam = completedSeam;
    schedulerSession.pendingSeam = null;
    playheadClockRef.pendingLoopSeam = null;
    playheadWrapCountRef.current += 1;
    recordSoundedMidiSeam(state, completedSeam, playheadWrapCountRef.current);
    state.completedAudioSeamsBeforeJump.push(completedSeam);
    if (
        state.browserCapture &&
        getOwnedRecordingClipIds().length > 0 &&
        schedulerSession.automaticPunch?.ready() !== true
    ) {
        stageUnstagedSeamAudioTakes({ current: state.current, seam: completedSeam, planned: false });
    }
    if (state.loopChanged) {
        state.loopEditRetiredSeam = true;
        if (
            state.current.isLooping &&
            state.current.loopEnd > state.current.loopStart &&
            adoptionBeat >= state.current.loopEnd
        ) {
            state.editPassEndBeat = adoptionBeat;
        }
    }
    schedulerSession.accumulatedPosition = beatAtSecondsFromAnchor(
        state.changes,
        adoptionBeat,
        -state.deltaSec,
        state.current.tempo
    );
    schedulerSession.lastScheduledBeat = adoptionBeat - REEMIT_EPSILON_BEATS;
}

function reanchorPendingSeamToDyingPass(state: PlanningState, pending: SchedulerPendingSeam): void {
    const { current, changes, now } = state;
    const { anchorAudioTime, anchorPosition } = pending;
    const audiblePositionAtEdit = beatAtSecondsFromAnchor(
        state.priorChanges,
        playheadClockRef.beat,
        now - playheadClockRef.audioTimeSeconds,
        state.priorTempo
    );
    if (state.loopChanged && current.isLooping && current.loopEnd > current.loopStart) {
        state.loopEditRetiredSeam = true;
    }
    if (state.browserCapture && getOwnedRecordingClipIds().length > 0) {
        observeRecordingPassEntry(audiblePositionAtEdit, now, false, true);
        if (state.loopChanged && current.isLooping && current.loopEnd > current.loopStart) {
            state.capturedEditBoundary = {
                endBeat: audiblePositionAtEdit,
                nextPassStartBeat: current.loopStart,
            };
        }
    }
    schedulerSession.pendingSeam = null;
    playheadClockRef.pendingLoopSeam = null;
    const dyingPositionAtPreviousTick = beatAtSecondsFromAnchor(
        changes,
        anchorPosition,
        state.previousTickTime - anchorAudioTime,
        current.tempo
    );
    if (current.isLooping && current.loopEnd > current.loopStart && dyingPositionAtPreviousTick >= current.loopEnd) {
        state.lateWrap = true;
        state.lateWrapSeamAudioTime = now;
        state.editPassEndBeat = audiblePositionAtEdit;
        const loopLength = current.loopEnd - current.loopStart;
        schedulerSession.accumulatedPosition =
            current.loopStart + positiveModulo(dyingPositionAtPreviousTick - current.loopStart, loopLength);
        schedulerSession.lastScheduledBeat = current.loopStart;
        resetMetronomeBeat(schedulerSession.accumulatedPosition);
        advanceSchedulerDiscontinuityEpoch();
        state.rackDiscontinuity = true;
    } else {
        schedulerSession.accumulatedPosition = dyingPositionAtPreviousTick;
        schedulerSession.lastScheduledBeat = dyingPositionAtPreviousTick - REEMIT_EPSILON_BEATS;
    }
}

function reanchorPendingSeamAfterEdit(state: PlanningState): void {
    const pending = schedulerSession.pendingSeam;
    if (pending === null) {
        schedulerSession.lastScheduledBeat = schedulerSession.accumulatedPosition - REEMIT_EPSILON_BEATS;
        return;
    }
    if (state.soundedSeamBeat !== null) {
        completedSeamReanchor(state, pending, state.soundedSeamBeat);
        return;
    }
    reanchorPendingSeamToDyingPass(state, pending);
}

function applyTempoOrLoopEdit(runtime: SchedulerRuntime, state: PlanningState): void {
    if (!state.tempoMapChanged && !state.baseTempoChanged && !state.loopChanged) {
        return;
    }
    runtime.loopAudioSchedule.reset();
    if (state.soundedSeam && state.now >= state.soundedSeam.seamAudioTime) {
        state.soundedSeamBeat = beatAtSecondsFromAnchor(
            state.priorChanges,
            state.soundedSeam.destinationBeat,
            state.now - state.soundedSeam.seamAudioTime,
            state.priorTempo
        );
    }
    if (state.tempoMapChanged || state.baseTempoChanged) {
        adoptEditedTempo(state);
    }
    schedulerSession.lastLoopSignature = state.loopSignature;
    schedulerSession.lastLoopSeamAudioTime = null;
    stopAllScheduled(state.now);
    for (const [key, time] of metronomeSchedulingState.firedClickTimes) {
        if (time > state.now) {
            metronomeSchedulingState.firedClickTimes.delete(key);
        }
    }
    forgetHeldNoteExpression();
    forgetHeldSynthVoices();
    discardStaleStoredMoves();
    state.reemitAfterEdit = true;
    stopActiveSources(schedulerSession.activeAudioSources, runtime.ctx);
    schedulerSession.scheduledAudioClips.clear();
    schedulerSession.scheduledFrozenTracks.clear();
    reanchorPendingSeamAfterEdit(state);
    resetMetronomeBeat(schedulerSession.lastScheduledBeat);
}

function advancePositionThroughTempo(runtime: SchedulerRuntime, state: PlanningState): void {
    state.priorPendingSeam = schedulerSession.pendingSeam;
    if (
        state.browserCapture &&
        state.loopChanged &&
        (!state.initial || !runtime.preparedInitial) &&
        getOwnedRecordingClipIds().length > 0
    ) {
        observeRecordingPassEntry(schedulerSession.accumulatedPosition, state.now, true);
    }
    const currentTempo = getTempoAtBeat(state.changes, schedulerSession.accumulatedPosition, state.current.tempo);
    const newPosition = beatAtSecondsFromAnchor(
        state.changes,
        schedulerSession.accumulatedPosition,
        state.deltaSec,
        state.current.tempo
    );
    if (state.browserCapture && (!state.initial || !runtime.preparedInitial) && getOwnedRecordingClipIds().length > 0) {
        observeRecordingPassEntry(newPosition, state.now);
    }
    state.currentTempo = currentTempo;
    state.newPosition = newPosition;
    state.tickStartPosition = schedulerSession.accumulatedPosition;
    state.dyingTickStartPosition = state.tickStartPosition;
    state.lookAheadBeats = schedulerLookAheadBeats(currentTempo);
}

function supersedePendingSeam(state: PlanningState): void {
    const pending = schedulerSession.pendingSeam;
    if (pending !== null && state.now >= pending.seamAudioTime) {
        state.supersededSoundedSeams = 1;
        state.completedAudioSeamsBeforeJump.push(pending);
        recordSoundedMidiSeam(state, pending, playheadWrapCountRef.current + 1);
    }
}

function resolveProjectedSeam(runtime: SchedulerRuntime, state: PlanningState) {
    if (!state.initial || !runtime.preparedInitial) {
        return projectLoopSeamWindow(
            state.current,
            state.changes,
            schedulerSession.accumulatedPosition,
            state.newPosition,
            state.lookAheadBeats,
            state.now
        );
    }
    return runtime.preparedInitial.seam ?? null;
}

function applyLateWrap(runtime: SchedulerRuntime, state: PlanningState): void {
    const { current, changes, now } = state;
    state.lateWrap = true;
    const loopLength = current.loopEnd - current.loopStart;
    let seamAudioTime = now;
    if (state.capturedEditBoundary === null && !state.loopEditRetiredSeam) {
        seamAudioTime += secondsBetweenBeats(changes, state.newPosition, current.loopEnd, current.tempo);
    }
    state.lateWrapSeamAudioTime = seamAudioTime;
    state.lateWrapReenteredRegion = true;
    state.lateWrapPassSeconds = secondsBetweenBeats(changes, current.loopStart, current.loopEnd, current.tempo);
    const secondsPastFirstSeam = now - seamAudioTime;
    state.lateWrapSeams = 1 + Math.max(0, Math.floor(secondsPastFirstSeam / state.lateWrapPassSeconds));
    const lastSeamAudioTime = seamAudioTime + (state.lateWrapSeams - 1) * state.lateWrapPassSeconds;
    schedulerSession.lastLoopSeamAudioTime = lastSeamAudioTime;
    const wrappedPastSeam = beatAtSecondsFromAnchor(
        changes,
        current.loopStart,
        Math.max(0, now - lastSeamAudioTime),
        current.tempo
    );
    state.newPosition = current.loopStart + positiveModulo(wrappedPastSeam - current.loopStart, loopLength);
    advanceSchedulerDiscontinuityEpoch(!state.reemitAfterEdit);
    state.rackDiscontinuity = true;
    schedulerSession.lastScheduledBeat = current.loopStart;
    state.tickStartPosition = current.loopStart;
    resetMetronomeBeat(state.newPosition);
    if (!state.reemitAfterEdit) {
        stopAllScheduled();
    }
    forgetHeldNoteExpression();
    forgetHeldSynthVoices();
    discardStaleStoredMoves();
    stopActiveSources(schedulerSession.activeAudioSources, runtime.ctx, seamAudioTime);
    schedulerSession.scheduledAudioClips.clear();
    schedulerSession.scheduledFrozenTracks.clear();
    supersedePendingSeam(state);
    schedulerSession.pendingSeam = null;
    playheadClockRef.pendingLoopSeam = null;
}

function applyScheduledSeam(
    state: PlanningState,
    projectedSeam: NonNullable<ReturnType<typeof projectLoopSeamWindow>>
): void {
    const { current, changes, now } = state;
    const seamAudioTime = now + projectedSeam.secondsToSeam;
    advanceSchedulerDiscontinuityEpoch(!state.reemitAfterEdit);
    state.rackDiscontinuity = true;
    state.tickStartPosition = current.loopStart;
    supersedePendingSeam(state);
    schedulerSession.pendingSeam = {
        seamAudioTime,
        destinationBeat: current.loopStart,
        endBeat: current.loopEnd,
        destinationSongSeconds: secondsBetweenBeats(changes, 0, current.loopStart, current.tempo),
        anchorAudioTime: now,
        anchorPosition: state.newPosition,
        stagedAudioClipIds: new Set<string>(),
    };
    schedulerSession.lastLoopSeamAudioTime = seamAudioTime;
    state.seam = {
        seamAudioTime,
        passPosition: state.newPosition,
        passHighWater: schedulerSession.lastScheduledBeat,
        passUpTo: current.loopEnd,
        wrappedUpTo: projectedSeam.wrappedUpTo,
        afterLateWrap: state.lateWrap,
    };
    state.newPosition = projectedSeam.wrappedPositionNow;
}

function planSeamAndLateWrap(runtime: SchedulerRuntime, state: PlanningState): void {
    const current = state.current;
    const insideLoopRegion =
        current.isLooping &&
        current.loopEnd > current.loopStart &&
        schedulerSession.accumulatedPosition < current.loopEnd;
    const projectedSeam = resolveProjectedSeam(runtime, state);
    if (insideLoopRegion && state.newPosition >= current.loopEnd) {
        applyLateWrap(runtime, state);
    } else if (projectedSeam) {
        applyScheduledSeam(state, projectedSeam);
    }
}

function frozenMidiOwnersOf(tracks: PlanningState['tracks']): Map<string, string> {
    const owners = new Map<string, string>();
    for (const track of tracks) {
        if (track.kind === 'midi' && track.freezeState.status === 'frozen' && track.freezeState.frozenBufferId) {
            owners.set(track.id, `${track.id}:${track.freezeState.frozenBufferId}`);
        }
    }
    return owners;
}

function updateFrozenMidiMedia(runtime: SchedulerRuntime, state: PlanningState): void {
    const tracks = trackStore.value?.tracks ?? [];
    state.tracks = tracks;
    const currentFrozenMidiOwners = frozenMidiOwnersOf(tracks);
    const changedMidiMediaTrackIds = new Set<string>();
    for (const trackId of new Set([...runtime.previousFrozenMidiOwners.keys(), ...currentFrozenMidiOwners.keys()])) {
        if (runtime.previousFrozenMidiOwners.get(trackId) !== currentFrozenMidiOwners.get(trackId)) {
            changedMidiMediaTrackIds.add(trackId);
        }
    }
    state.unfrozeMidiMedia = tracks.some(
        (track) =>
            track.kind === 'midi' &&
            !currentFrozenMidiOwners.has(track.id) &&
            runtime.previousFrozenMidiOwners.has(track.id)
    );
    runtime.previousFrozenMidiOwners = currentFrozenMidiOwners;
    state.changedMidiMediaTrackIds = changedMidiMediaTrackIds;
}

function applyLateWindowPolicy(state: PlanningState): void {
    const windowPosition = state.seam ? state.seam.passPosition : state.newPosition;
    const skipsStalledSpan =
        state.deltaSec > SCHEDULE_AHEAD_SECONDS &&
        schedulerSession.lastScheduledBeat < windowPosition &&
        secondsBetweenBeats(state.changes, schedulerSession.lastScheduledBeat, windowPosition, state.current.tempo) >
            SCHEDULE_AHEAD_SECONDS;
    state.skipsStalledSpan = skipsStalledSpan;
    if (!skipsStalledSpan) {
        return;
    }
    schedulerSession.lastScheduledBeat = windowPosition;
    if (state.seam) {
        state.seam.passHighWater = windowPosition;
    }
    if (!state.rackDiscontinuity) {
        advanceSchedulerDiscontinuityEpoch();
        state.rackDiscontinuity = true;
    } else {
        advancePreviewRelocationEpoch();
    }
}

function beginSchedulerTickPlan(runtime: SchedulerRuntime, initial: boolean): SchedulerTickContext | null {
    const state = createPlanningState(runtime, initial);
    if (state === null) {
        return null;
    }
    classifyTickChange(state);
    applyTempoOrLoopEdit(runtime, state);
    advancePositionThroughTempo(runtime, state);
    planSeamAndLateWrap(runtime, state);
    updateFrozenMidiMedia(runtime, state);
    if (!planFollowActionRelocation(runtime, state)) {
        return null;
    }
    applyLateWindowPolicy(state);
    return state;
}

function completeSchedulerTickPlan(tick: SchedulerTickContext): void {
    const { changes, current, jumpClosedRecordingPasses, newPosition, now, seam, supersededSoundedSeams } = tick;
    schedulerSession.accumulatedPosition = newPosition;

    // The audio-clock instant the published position is for — sampled at
    // this tick's start, so the anchor stays exact even though the commit
    // lands after the awaits above. `captureGestureBeat` projects from this
    // pair, which is why it must be published with the position and never
    // on its own.
    //
    // A scheduled seam publishes the audible position, not the scheduler's
    // integration: on the seam tick itself the dying pass is still what
    // sounds, and until the seam instant arrives the incoming pass's
    // position is negative-phase — before loopStart — which no reader may
    // see. The published clock follows the dying pass through that window,
    // integrated from where the seam tick saw it and clamped at loopEnd —
    // always a valid positive-phase position — and resumes the map-exact
    // position at the seam. Scheduling decisions — punch, follow actions,
    // the windows themselves — stay on `newPosition` above: they are about
    // material *this* scheduler emitted, against its own clock (ADR 0039).
    // Counted beside the seam's own wrap, for the same reason: the
    // destination is the first position of the pass the count now names.
    // A loop edit that cancelled the seam ends one pass too, which a late
    // wrap at the edit has already counted.
    playheadWrapCountRef.current += supersededSoundedSeams + jumpClosedRecordingPasses;
    let completedPendingSeam = false;
    let completedPendingSeamEntry: SchedulerPendingSeam | null = null;
    if (schedulerSession.pendingSeam !== null && now >= schedulerSession.pendingSeam.seamAudioTime) {
        completedPendingSeam = true;
        const completedSeam = schedulerSession.pendingSeam;
        completedPendingSeamEntry = completedSeam;
        schedulerSession.pendingSeam = null;
        playheadClockRef.pendingLoopSeam = null;
        // The seam instant has passed: the pass the published clock has
        // shown until now ended, and `publishedBeat` below is the first
        // wrapped one. Counting here — not at the look-ahead seam
        // detection — keeps the count on the same page as the cursor a
        // reader sees beside it.
        playheadWrapCountRef.current += 1;
        recordSoundedMidiSeam(tick, completedSeam, playheadWrapCountRef.current);
    }
    tick.completedPendingSeam = completedPendingSeam;
    tick.completedPendingSeamEntry = completedPendingSeamEntry;
    let publishedBeat = newPosition;
    if (seam) {
        publishedBeat = seam.passPosition;
    } else if (schedulerSession.pendingSeam !== null) {
        // Still-future seam: the incoming pass's integration is negative
        // phase until the seam instant arrives, so publish the dying
        // pass's continued position instead.
        publishedBeat = Math.min(
            current.loopEnd,
            beatAtSecondsFromAnchor(
                changes,
                schedulerSession.pendingSeam.anchorPosition,
                now - schedulerSession.pendingSeam.anchorAudioTime,
                current.tempo
            )
        );
    }
    tick.publishedBeat = publishedBeat;
}

export const schedulerTickPlanning = {
    begin: beginSchedulerTickPlan,
    complete: completeSchedulerTickPlan,
};
