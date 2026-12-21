import { activeRecordingRef, trackStore } from '#/modules/Arrangement/stores';
import { observeRecordingPassEntry } from '#/modules/Arrangement/useCases';
import { stopAllScheduled } from '#/modules/AudioEngine/useCases';

import { getTempoAtBeat, secondsBetweenBeats } from '../../models/TempoMap';
import { playheadClockRef } from '../../stores/playheadClockRef';
import { playheadWrapCountRef } from '../../stores/playheadWrapCountRef';
import { tempoMapStore, type TempoChange } from '../../stores/tempoMapStore';
import { transportStore } from '../../stores/transportStore';
import { evaluateFollowActions } from '../evaluateFollowActions';
import { discardStaleStoredMoves } from '../scheduling/discardStaleStoredMoves';
import { forgetHeldNoteExpression } from '../scheduling/forgetHeldNoteExpression';
import { resetMetronomeBeat } from '../scheduling/resetMetronomeBeat';
import { recordingLifecycle } from '../transportControls/recordingLifecycle';

import { advancePreviewRelocationEpoch } from './advancePreviewRelocationEpoch';
import { advanceSchedulerDiscontinuityEpoch } from './advanceSchedulerDiscontinuityEpoch';
import { beatAtSecondsFromAnchor } from './beatAtSecondsFromAnchor';
import { projectLoopSeamWindow, SCHEDULE_AHEAD_SECONDS } from './projectLoopSeamWindow';
import { readNativeEngineCursorBeats } from './readNativeEngineCursorBeats';
import { schedulerLookAheadBeats } from './schedulerLookAheadBeats';
import { schedulerSession, stopActiveSources } from './schedulerSession';
import { type LoopSeamEmission, type SchedulerRuntime, type SchedulerTickContext } from './schedulerSessionContext';

function loopSignatureOf(state: { isLooping: boolean; loopStart: number; loopEnd: number }): string {
    return `${state.isLooping ? 1 : 0}:${state.loopStart}:${state.loopEnd}`;
}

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

function beginSchedulerTickPlan(runtime: SchedulerRuntime, initial: boolean): SchedulerTickContext | null {
    const { cancellation, ctx, loopAudioSchedule, readCapture } = runtime;
    const preparedInitial = runtime.preparedInitial;
    if (!cancellation.isCurrent()) {
        return null;
    }
    const current = transportStore.value;
    if (!current?.isPlaying) {
        return null;
    }

    const now = ctx.currentTime;
    if (!initial && runtime.initialSchedulingAnchor !== undefined && now < runtime.initialSchedulingAnchor) {
        return null;
    }
    schedulerSession.observeTempoPreviewClock?.();
    const nativeCaptureBeat = readNativeEngineCursorBeats();
    const captureRead = readCapture();
    const browserCapture = captureRead.carrier === 'browser';
    const soundedSeam = schedulerSession.pendingSeam;
    if (browserCapture && soundedSeam && now >= soundedSeam.seamAudioTime) {
        recordingLifecycle.observeCaptureClock(
            soundedSeam.destinationBeat,
            soundedSeam.seamAudioTime,
            true,
            undefined,
            soundedSeam.destinationSongSeconds
        );
    }
    const priorTempo = runtime.previousTempo;
    runtime.previousTempo = current.tempo;
    const priorChanges = schedulerSession.lastTempoMapChanges ?? [];
    // The previous tick's clock instant, before the overwrite below. A
    // pending seam re-anchors on it (below): the main integration then
    // carries the re-anchored position across this tick's own `deltaSec`,
    // landing exactly on `now`. Integrating the anchor all the way to `now`
    // first counted the previous-tick-to-now span twice — notes re-emitted
    // after the edit fired one grain early and the loop wrapped one grain
    // early.
    const previousTickTime = schedulerSession.lastTickTime;
    // The song position is a function of the audio clock, so the tick
    // advances by all of the audio time since the last one. A suspended
    // context does not leap: `suspend()` stops `currentTime`, which only
    // ever reads the frame after the last rendered block. A gap wider than
    // the look-ahead is a running context whose main thread was late (GC,
    // a long task, throttled worker messages) while the audio already
    // scheduled kept playing, and every emission after it must stay on the
    // clock those sources follow.
    const deltaSec = initial ? 0 : Math.max(0, now - schedulerSession.lastTickTime);
    schedulerSession.lastTickTime = now;

    // Read the live tempo-map reference (stable across ticks unless the store
    // is replaced by an edit) for change detection; fall back to [] only for
    // the actual tempo lookups so an absent map never spuriously invalidates.
    const liveChanges = tempoMapStore.value?.changes ?? null;
    const changes = liveChanges ?? [];

    // A mid-playback tempo-map or loop-region edit changes the beat→time
    // alignment of clips, but the dedup Set still marks them scheduled and
    // would never re-emit them at the new rate. Loop-wrap already clears the
    // Set; this covers the edit-while-playing case. Re-emit by clearing the
    // dedup Sets and tearing down the stale-aligned active sources, exactly as
    // the wrap path does. A pending seam is re-anchored on the dying pass
    // (below); otherwise the playhead and the metronome stay where they are.
    const loopSignature = loopSignatureOf(current);
    const tempoMapChanged =
        schedulerSession.lastTempoMapChanges !== liveChanges && !haveSameTempoChanges(priorChanges, changes);
    schedulerSession.lastTempoMapChanges = liveChanges;
    const loopChanged = schedulerSession.lastLoopSignature !== loopSignature;
    let rackDiscontinuity = false;
    // #4905 — set when a wrap arm runs this tick (the seam-edit re-anchor
    // below or the late wrap further down): the dying pass crossed loopEnd,
    // and the wrap replaced the scanned position before the punch checks
    // below.
    let lateWrap = false;
    let lateWrapSeamAudioTime: number | null = null;
    // The seams the late wrap crossed, one pass apart from the first: more
    // than one after a stall longer than a pass, or a region shorter than
    // a tick. Each is a wrap the audio played and a pass the recorder took.
    let lateWrapSeams = 1;
    let lateWrapPassSeconds = 0;
    // Set by the late wrap proper (not the seam-edit re-anchor): the
    // playhead re-entered the region this tick, so the window it opens is
    // projected against the loop end like any other.
    let lateWrapReenteredRegion = false;
    // A scheduled seam whose instant passed before this tick's late wrap or
    // newly scheduled seam replaced it: the audio wrapped there, and its pass
    // take was staged at detection, so the replacement only counts it. The
    // follow-action jump counts the seam it supersedes itself.
    let supersededSoundedSeams = 0;
    function supersedePendingSeam(): void {
        const pending = schedulerSession.pendingSeam;
        if (pending !== null && now >= pending.seamAudioTime) {
            supersededSoundedSeams = 1;
        }
    }
    let editPassEndBeat: number | undefined;
    let capturedEditBoundary: { endBeat: number; nextPassStartBeat: number } | null = null;
    // Set when an edit's teardown cuts the look-ahead: the window that
    // re-emits it opens where playback stands (or at the loop start), and
    // like a jump's it must restore the stored controllers in force there.
    let reemitAfterEdit = false;
    const baseTempoChanged = current.tempo !== priorTempo && changes.length === 0;
    let soundedTempoAdoptionBeat: number | null = null;
    if (tempoMapChanged || baseTempoChanged || loopChanged) {
        loopAudioSchedule.reset();
        if (tempoMapChanged || baseTempoChanged) {
            // Pending input follows the effective beat/time epoch. Owners
            // whose first frame already sounded keep their frozen epoch.
            // After a sounded seam, the old map carries its incoming pass
            // up to this tick's teardown. The new browser tempo is adopted
            // here, not when its optimistic store publication first appears.
            if (soundedSeam && now >= soundedSeam.seamAudioTime) {
                soundedTempoAdoptionBeat = beatAtSecondsFromAnchor(
                    priorChanges,
                    soundedSeam.destinationBeat,
                    now - soundedSeam.seamAudioTime,
                    priorTempo
                );
            }
            const epochBeat = soundedTempoAdoptionBeat ?? playheadClockRef.beat;
            if (browserCapture) {
                recordingLifecycle.observeCaptureClock(
                    epochBeat,
                    soundedTempoAdoptionBeat === null ? playheadClockRef.audioTimeSeconds : now,
                    true,
                    now,
                    secondsBetweenBeats(changes, 0, epochBeat, current.tempo)
                );
            }
        }
        schedulerSession.lastLoopSignature = loopSignature;
        // A wrap tail the fence was sparing is gone with the teardown, and
        // the region the seam pivoted on may be the one this edit replaced:
        // the device read must not map back across it (#4784).
        schedulerSession.lastLoopSeamAudioTime = null;
        stopAllScheduled();
        // The notes it silenced are over: the re-emitted window carries none of them on.
        forgetHeldNoteExpression();
        // The teardown stops notes, not pedals or controllers (a controller
        // is state), so the stored moves still queued for the cut look-ahead
        // would apply at their old frames after the re-emitted window: drop
        // them on every device stored playback posted to. The re-emitted
        // window restores the values in force where it opens and lifts a
        // pedal only where nothing is in force, so a pedal the lane holds
        // down is never lifted and pressed again.
        discardStaleStoredMoves();
        reemitAfterEdit = true;
        stopActiveSources(schedulerSession.activeAudioSources, ctx);
        schedulerSession.scheduledAudioClips.clear();
        schedulerSession.scheduledFrozenTracks.clear();
        // MIDI notes have no dedup Set — they are gated by the monotonic
        // high-water mark, which `stopAllScheduled`'s allNotesOff does not
        // move. Without rewinding it, every note already emitted into the
        // current look-ahead is silenced here and then blocked from
        // re-emission (`unswungStartBeat < lastScheduledBeat`), so a
        // tempo or loop edit drops a window of notes outright while audio
        // clips re-align (audit MD-5). Rewinding to the live position
        // re-opens exactly the window that was just cut, at the new rate.
        // The metronome is unaffected: it dedups on its own `lastBeat` and
        // on already-fired click times, neither of which this touches.
        //
        // A pending loop seam is anchored against the map this edit just
        // replaced: its seam instant, its dying-pass anchor, and the
        // incoming pass's negative-phase integration all describe the old
        // timeline. Keeping it publishes the old anchor under the new map
        // and strands the scheduler in negative phase once the stale
        // instant passes; rewinding the high-water mark onto the
        // negative-phase position below would re-open the emission window
        // at the incoming phase, so the dying pass's remaining material —
        // just cut by the teardown — would never re-emit. Re-anchor on the
        // dying pass instead: integrate its anchored position to the
        // PREVIOUS tick's instant through the NEW map and resume there —
        // the main integration below then advances it by this tick's
        // `deltaSec` onto `now`, exactly as an ordinary tick would have
        // before the seam was detected. Integrating the anchor all the way
        // to `now` counted the previous-tick-to-now span twice: notes
        // re-emitted after the edit fired one grain early and the loop
        // wrapped one grain early. That keeps the published clock inside
        // [loopStart, loopEnd]. An edit that lands after the stale seam
        // instant has already carried the pass boundary — fall through to
        // an ordinary wrap.
        if (schedulerSession.pendingSeam !== null && soundedTempoAdoptionBeat !== null) {
            // A completed seam cannot be cancelled into the dying pass.
            // Re-anchor backwards by the span the main integration below
            // will advance, so the adopted epoch lands exactly on `now`.
            schedulerSession.pendingSeam = null;
            playheadClockRef.pendingLoopSeam = null;
            playheadWrapCountRef.current += 1;
            schedulerSession.accumulatedPosition = beatAtSecondsFromAnchor(
                changes,
                soundedTempoAdoptionBeat,
                -deltaSec,
                current.tempo
            );
            schedulerSession.lastScheduledBeat = soundedTempoAdoptionBeat - REEMIT_EPSILON_BEATS;
        } else if (schedulerSession.pendingSeam !== null) {
            const { anchorAudioTime, anchorPosition } = schedulerSession.pendingSeam;
            const audiblePositionAtEdit = beatAtSecondsFromAnchor(
                priorChanges,
                playheadClockRef.beat,
                now - playheadClockRef.audioTimeSeconds,
                priorTempo
            );
            if (browserCapture && activeRecordingRef.current.length > 0) {
                observeRecordingPassEntry(audiblePositionAtEdit, now, false, true);
                if (loopChanged && current.isLooping && current.loopEnd > current.loopStart) {
                    capturedEditBoundary = {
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
                previousTickTime - anchorAudioTime,
                current.tempo
            );
            if (
                current.isLooping &&
                current.loopEnd > current.loopStart &&
                dyingPositionAtPreviousTick >= current.loopEnd
            ) {
                // #4905 — this arm carries the same wrap law as the late
                // wrap: the dying pass crossed loopEnd before the edit, the
                // re-anchored position below is the incoming pass's, and a
                // region at or below the look-ahead never presents a scan
                // at or past the punch-out beat afterwards — a punch
                // recording open across the wrap is due at the wrap itself.
                // Its pass-span takes stage with the late wrap's, after the
                // punch checks below, not here.
                lateWrap = true;
                lateWrapSeamAudioTime = now;
                editPassEndBeat = audiblePositionAtEdit;
                const loopLength = current.loopEnd - current.loopStart;
                schedulerSession.accumulatedPosition =
                    current.loopStart + positiveModulo(dyingPositionAtPreviousTick - current.loopStart, loopLength);
                // The gate is inclusive at its lower bound, so `loopStart`
                // exactly — the same anchor the wrap paths use.
                schedulerSession.lastScheduledBeat = current.loopStart;
                resetMetronomeBeat(schedulerSession.accumulatedPosition);
                advanceSchedulerDiscontinuityEpoch();
                rackDiscontinuity = true;
            } else {
                schedulerSession.accumulatedPosition = dyingPositionAtPreviousTick;
                schedulerSession.lastScheduledBeat = dyingPositionAtPreviousTick - REEMIT_EPSILON_BEATS;
            }
        } else {
            schedulerSession.lastScheduledBeat = schedulerSession.accumulatedPosition - REEMIT_EPSILON_BEATS;
        }
    }

    if (browserCapture && loopChanged && activeRecordingRef.current.length > 0) {
        observeRecordingPassEntry(schedulerSession.accumulatedPosition, now, true);
    }
    const currentTempo = getTempoAtBeat(changes, schedulerSession.accumulatedPosition, current.tempo);
    // Advance through the tempo map, not at the tick-start tempo (#4658).
    // `beatAtSecondsFromAnchor` inverts `secondsBetweenBeats` over this
    // tick's elapsed span, so a tick crossing a tempo change moves the
    // position the exact integrated distance instead of the whole span at
    // the left-endpoint rate — the position no longer accumulates the
    // crossing error, and at every tick `accumulatedPosition` equals the
    // tempo map's beat at the current audio time. With a flat map this is
    // exactly the old `accumulated + deltaSec * beatsPerSecond`.
    let newPosition = beatAtSecondsFromAnchor(changes, schedulerSession.accumulatedPosition, deltaSec, current.tempo);
    if (browserCapture && activeRecordingRef.current.length > 0) {
        observeRecordingPassEntry(newPosition, now);
    }
    // Where this tick's window opens, before the advance below commits
    // `newPosition`. Punch-in needs it to tell "rolled across the punch
    // point during this tick" from "was already inside the region when the
    // transport started". A relocation restarts the window at its
    // destination, so re-anchor this alongside `lastScheduledBeat`.
    let tickStartPosition = schedulerSession.accumulatedPosition;
    // The dying pass's own window opening. The seam branch below repoints
    // `tickStartPosition` at the incoming pass's `loopStart`, but a punch
    // decided on a seam tick belongs to the dying pass and anchors on the
    // window that was open when its region was crossed.
    const dyingTickStartPosition = tickStartPosition;

    const lookAheadBeats = schedulerLookAheadBeats(currentTempo);
    // The horizon used to DETECT the seam. The emitted window is derived
    // from the committed position further down — a follow action may still
    // relocate the transport past this point, and its window opens at the
    // destination, not here.
    let seam: LoopSeamEmission | null = null;

    // Both wrap paths only fire for a playhead inside (or before) the
    // region. A playhead already at or past loopEnd plays straight through
    // untouched: that is the native engine's stated meaning of a locate
    // past loopEnd (scheduler.rs frames_until_loop_end) and
    // projectRollPosition (#4117).
    const insideLoopRegion =
        current.isLooping &&
        current.loopEnd > current.loopStart &&
        schedulerSession.accumulatedPosition < current.loopEnd;
    // The scheduled seam hands a pass over one look-ahead early, so it can
    // only serve a region longer than that look-ahead: in a shorter one the
    // horizon crosses again the moment the wrapped position rises clear of
    // loopEnd minus the look-ahead, and the seam branch re-arms on
    // consecutive ticks — advancing the discontinuity epoch and panicking
    // the rack many times per physical wrap. Such regions keep the old
    // post-crossing wrap: exactly one discontinuity per boundary.
    let projectedSeam = preparedInitial?.seam ?? null;
    if (!initial || !preparedInitial) {
        projectedSeam = projectLoopSeamWindow(
            current,
            changes,
            schedulerSession.accumulatedPosition,
            newPosition,
            lookAheadBeats,
            now
        );
    }

    if (insideLoopRegion && newPosition >= current.loopEnd) {
        // Late wrap: the playhead itself crossed loopEnd this tick. Only
        // reachable when a main-thread stall outran the look-ahead, a
        // region is no longer than the look-ahead (or an edit moved the
        // region onto the playhead) — the scheduled seam below otherwise
        // wraps one look-ahead before this can happen. Behaviour is the
        // old post-crossing wrap: stop the stale look-ahead, wrap, re-emit
        // from the seam. The overshoot is measured in audio time from the
        // seam, folded into one pass and re-entered at loopStart through
        // the map, so a tempo change past the seam is never charged to it.
        lateWrap = true;

        const loopLength = current.loopEnd - current.loopStart;
        // A loop edit that retired an unsounded seam starts its new region
        // at the edit instant. Its reprojected position cannot make a
        // boundary sound before the edit that created that region.
        let seamAudioTime = now;
        if (capturedEditBoundary === null) {
            seamAudioTime += secondsBetweenBeats(changes, newPosition, current.loopEnd, current.tempo);
        }
        lateWrapSeamAudioTime = seamAudioTime;
        lateWrapReenteredRegion = true;
        // Every pass after the first seam costs the loop's own integrated
        // span, never the map past loopEnd, so the playhead lands where the
        // audio clock is in the current pass and each seam on the way
        // counts.
        lateWrapPassSeconds = secondsBetweenBeats(changes, current.loopStart, current.loopEnd, current.tempo);
        const secondsPastFirstSeam = now - seamAudioTime;
        lateWrapSeams = 1 + Math.max(0, Math.floor(secondsPastFirstSeam / lateWrapPassSeconds));
        const lastSeamAudioTime = seamAudioTime + (lateWrapSeams - 1) * lateWrapPassSeconds;
        // #4784 — the wrap the device read maps back across for one
        // compensation window: for that long the audio a compensated track
        // is fed is still the dying pass's tail.
        schedulerSession.lastLoopSeamAudioTime = lastSeamAudioTime;
        const wrappedPastSeam = beatAtSecondsFromAnchor(
            changes,
            current.loopStart,
            Math.max(0, now - lastSeamAudioTime),
            current.tempo
        );
        newPosition = current.loopStart + positiveModulo(wrappedPastSeam - current.loopStart, loopLength);
        advanceSchedulerDiscontinuityEpoch(!reemitAfterEdit);
        rackDiscontinuity = true;
        // Anchor the next window at the seam itself. The gate is inclusive
        // at its lower bound, so `loopStart` exactly — nudging below it
        // would re-open the seam a second time.
        schedulerSession.lastScheduledBeat = current.loopStart;
        tickStartPosition = current.loopStart;
        resetMetronomeBeat(newPosition);
        stopAllScheduled();
        // The notes it silenced are over: the window opening at the loop start
        // carries none of them on.
        forgetHeldNoteExpression();
        // Stops notes, not pedals or controllers: drop the stored moves still
        // queued for the old position, as the edit teardown above does; the
        // window opening at the loop start restores what is in force there.
        discardStaleStoredMoves();
        // Fenced at the seam, each source by its own compensation: the
        // loop-end tail a compensated source is still due outlives the seam
        // instant (#4784). An uncompensated source is cut at the seam
        // unchanged.
        stopActiveSources(schedulerSession.activeAudioSources, ctx, seamAudioTime);
        schedulerSession.scheduledAudioClips.clear();
        schedulerSession.scheduledFrozenTracks.clear();
        supersedePendingSeam();
        schedulerSession.pendingSeam = null;
        playheadClockRef.pendingLoopSeam = null;
    } else if (projectedSeam) {
        // #4656 — scheduled seam: the look-ahead horizon reaches the seam
        // while the playhead is still short of it. Wrap the scheduling
        // window, not the playhead. The old code ran the horizon past
        // loopEnd, scheduled post-loop material, and only wrapped after
        // the overshoot — so the loop-start downbeat was requested up to
        // one grain behind the audio clock on every pass, and post-loop
        // sources were cut mid-sound at the wrap. Here the tick emits two
        // windows: the dying pass's remainder, clipped at loopEnd, and the
        // incoming pass's opening window at audio times continuing from
        // the seam instant — putting the downbeat ahead of the clock and
        // never scheduling anything past the seam.
        const seamAudioTime = now + projectedSeam.secondsToSeam;
        // The incoming pass's own position at `now`. Before the seam it is
        // negative-phase — the beat the incoming pass will have been at,
        // read backwards from loopStart — and the scheduling helpers turn
        // it into exact seam-continuing times: `now + seconds(
        // wrappedPositionNow → beat)` collapses to `seamAudioTime +
        // seconds(loopStart → beat)`. After the seam (stalled tick) it is
        // the ordinary overshoot position.
        const wrappedPositionNow = projectedSeam.wrappedPositionNow;
        // The same look-ahead the dying pass's window would have had,
        // continued into the incoming pass from the seam instant and
        // clipped at loopEnd. Longer ticks then re-detect the seam each
        // pass instead of scheduling across it.
        const wrappedUpTo = projectedSeam.wrappedUpTo;

        advanceSchedulerDiscontinuityEpoch(!reemitAfterEdit);
        rackDiscontinuity = true;
        tickStartPosition = current.loopStart;
        // The handover between the two windows happens between their
        // emissions below — the dying pass's events belong to the pass
        // that is ending and must be emitted against its own position and
        // its own dedup keys first. Only then are the sources fenced at
        // the seam instant, the dedup keys cleared for the incoming pass,
        // and the metronome re-anchored at loopStart.
        supersedePendingSeam();
        schedulerSession.pendingSeam = {
            seamAudioTime,
            destinationBeat: current.loopStart,
            destinationSongSeconds: secondsBetweenBeats(changes, 0, current.loopStart, current.tempo),
            anchorAudioTime: now,
            anchorPosition: newPosition,
        };
        // #4784 — recorded at detection, not when the instant arrives, so
        // the device read maps back across the region for exactly the
        // compensation window (the reader ignores it while the seam is
        // still ahead). A jump that supersedes this seam clears it below.
        schedulerSession.lastLoopSeamAudioTime = seamAudioTime;
        seam = {
            seamAudioTime,
            passPosition: newPosition,
            passHighWater: schedulerSession.lastScheduledBeat,
            passUpTo: current.loopEnd,
            wrappedUpTo,
            afterLateWrap: false,
        };
        newPosition = wrappedPositionNow;
    }

    const tracks = trackStore.value?.tracks ?? [];
    const currentFrozenMidiOwners = new Map<string, string>();
    for (const track of tracks) {
        if (track.kind === 'midi' && track.freezeState.status === 'frozen' && track.freezeState.frozenBufferId) {
            currentFrozenMidiOwners.set(track.id, `${track.id}:${track.freezeState.frozenBufferId}`);
        }
    }
    const changedMidiMediaTrackIds = new Set<string>();
    for (const trackId of new Set([...runtime.previousFrozenMidiOwners.keys(), ...currentFrozenMidiOwners.keys()])) {
        if (runtime.previousFrozenMidiOwners.get(trackId) !== currentFrozenMidiOwners.get(trackId)) {
            changedMidiMediaTrackIds.add(trackId);
        }
    }
    const unfrozeMidiMedia = tracks.some(
        (track) =>
            track.kind === 'midi' &&
            !currentFrozenMidiOwners.has(track.id) &&
            runtime.previousFrozenMidiOwners.has(track.id)
    );
    runtime.previousFrozenMidiOwners = currentFrozenMidiOwners;
    // On a scheduled-seam tick the audible transport is still finishing the
    // dying pass, so the follow-action scan covers its remaining advance —
    // the same window a non-seam tick would scan — rather than the incoming
    // pass's negative-phase position.
    const { jumpToPosition: rawJumpToPosition, shouldStop } = evaluateFollowActions(
        tracks,
        schedulerSession.accumulatedPosition,
        seam ? seam.passPosition : newPosition
    );
    const jumpToPosition = rawJumpToPosition;

    if (shouldStop) {
        schedulerSession.onStopRequested?.();
        return null;
    }

    let capturedJumpBoundary: { endBeat: number; nextPassStartBeat: number } | null = null;
    let jumpClosedRecordingPasses = 0;
    if (jumpToPosition !== null) {
        loopAudioSchedule.reset();
        const pending = schedulerSession.pendingSeam;
        if (pending !== null && activeRecordingRef.current.length > 0) {
            let endingBeat = newPosition;
            if (seam) {
                endingBeat = seam.passPosition;
            } else if (now < pending.seamAudioTime) {
                endingBeat = beatAtSecondsFromAnchor(
                    changes,
                    pending.anchorPosition,
                    now - pending.anchorAudioTime,
                    current.tempo
                );
            }
            if (browserCapture) {
                observeRecordingPassEntry(endingBeat, now, false, true);
            }
            capturedJumpBoundary = { endBeat: endingBeat, nextPassStartBeat: jumpToPosition };
            // The relocation ends the pass it interrupts, after the pass the
            // superseded seam already closed when its instant has passed
            // uncounted.
            jumpClosedRecordingPasses = now >= pending.seamAudioTime ? 2 : 1;
        }
        // The relocation supersedes the seam this tick may have scheduled.
        seam = null;
        schedulerSession.pendingSeam = null;
        playheadClockRef.pendingLoopSeam = null;
        // And the wrap it was to pivot on never happened — the fence below
        // is the teardown semantic, so the device read must not map back
        // across a region on the strength of this record (#4784).
        schedulerSession.lastLoopSeamAudioTime = null;
        newPosition = jumpToPosition;
        if (browserCapture && activeRecordingRef.current.length > 0) {
            observeRecordingPassEntry(newPosition, now, true);
        }
        advanceSchedulerDiscontinuityEpoch();
        rackDiscontinuity = true;
        schedulerSession.lastScheduledBeat = newPosition;
        tickStartPosition = newPosition;
        resetMetronomeBeat(newPosition);
        stopAllScheduled();
        // The notes it silenced are over: the window opening at the destination
        // carries none of them on.
        forgetHeldNoteExpression();
        // Stops notes, not pedals or controllers: drop the stored moves still
        // queued for the old position, as the edit teardown above does; the
        // window opening at the destination restores what is in force there.
        discardStaleStoredMoves();
        stopActiveSources(schedulerSession.activeAudioSources, ctx);
        schedulerSession.scheduledAudioClips.clear();
        schedulerSession.scheduledFrozenTracks.clear();
    } else if (lateWrapReenteredRegion) {
        // The pass a late wrap opened can already reach its own loop end
        // within one look-ahead. It hands over at that seam as any pass
        // does: its window stops at loopEnd and the next pass's opening
        // window continues from the seam instant, ahead of the clock,
        // instead of one window running on past loopEnd.
        const nextSeam = projectLoopSeamWindow(current, changes, current.loopStart, newPosition, lookAheadBeats, now);
        if (nextSeam) {
            const seamAudioTime = now + nextSeam.secondsToSeam;
            schedulerSession.pendingSeam = {
                seamAudioTime,
                destinationBeat: current.loopStart,
                destinationSongSeconds: secondsBetweenBeats(changes, 0, current.loopStart, current.tempo),
                anchorAudioTime: now,
                anchorPosition: newPosition,
            };
            schedulerSession.lastLoopSeamAudioTime = seamAudioTime;
            seam = {
                seamAudioTime,
                passPosition: newPosition,
                passHighWater: schedulerSession.lastScheduledBeat,
                passUpTo: current.loopEnd,
                wrappedUpTo: nextSeam.wrappedUpTo,
                afterLateWrap: true,
            };
            newPosition = nextSeam.wrappedPositionNow;
        }
    }

    // Late policy. After a main-thread stall the window's start can be
    // behind the clock: the events between it and the playhead fell due
    // while no tick ran. How far behind is measured in the audio time from
    // the window start to the playhead, in the pass the playhead is in.
    // Up to one look-ahead overdue, the window keeps its start and those
    // events are emitted at once, at most a look-ahead late, which is the
    // lateness any tick already tolerates. Further behind, a burst of stale
    // events is not replayed and the grid stays on the audio clock, so the
    // window opens at the playhead: a click, a note-on or a stored
    // controller move whose time passed is dropped, while an audio clip or
    // frozen track sounding there joins mid-buffer at its due content. That
    // skipping window is a relocation of the scheduling window: the stored
    // controllers, and the channel bend the sounding notes follow, are
    // chased to their value at the playhead, and the Yeast runtime, whose
    // input lost the skipped span's releases, is panicked.
    // A tick no longer than the look-ahead never skips: its window starts no
    // earlier than the last tick's position (less a re-emit epsilon), so
    // it is at most that tick's span overdue. A window still ahead of the
    // playhead is not overdue at all; only one behind it pays for the
    // integration.
    const windowPosition = seam ? seam.passPosition : newPosition;
    const skipsStalledSpan =
        deltaSec > SCHEDULE_AHEAD_SECONDS &&
        schedulerSession.lastScheduledBeat < windowPosition &&
        secondsBetweenBeats(changes, schedulerSession.lastScheduledBeat, windowPosition, current.tempo) >
            SCHEDULE_AHEAD_SECONDS;
    if (skipsStalledSpan) {
        schedulerSession.lastScheduledBeat = windowPosition;
        if (seam) {
            seam.passHighWater = windowPosition;
        }
        if (!rackDiscontinuity) {
            advanceSchedulerDiscontinuityEpoch();
            rackDiscontinuity = true;
        } else {
            advancePreviewRelocationEpoch();
        }
    }

    return {
        initial,
        current,
        now,
        nativeCaptureBeat,
        captureRead,
        browserCapture,
        changes,
        liveChanges,
        currentTempo,
        newPosition,
        tickStartPosition,
        dyingTickStartPosition,
        lookAheadBeats,
        seam,
        publishedBeat: newPosition,
        lateWrap,
        lateWrapSeamAudioTime,
        lateWrapSeams,
        lateWrapPassSeconds,
        editPassEndBeat,
        capturedEditBoundary,
        capturedJumpBoundary,
        jumpToPosition,
        reemitAfterEdit,
        skipsStalledSpan,
        unfrozeMidiMedia,
        changedMidiMediaTrackIds,
        rackDiscontinuity,
        supersededSoundedSeams,
        jumpClosedRecordingPasses,
    };
}

function completeSchedulerTickPlan(tick: SchedulerTickContext): void {
    const {
        capturedEditBoundary,
        changes,
        current,
        jumpClosedRecordingPasses,
        lateWrap,
        newPosition,
        now,
        seam,
        supersededSoundedSeams,
    } = tick;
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
    if (capturedEditBoundary !== null && !lateWrap) {
        playheadWrapCountRef.current += 1;
    }
    if (schedulerSession.pendingSeam !== null && now >= schedulerSession.pendingSeam.seamAudioTime) {
        schedulerSession.pendingSeam = null;
        playheadClockRef.pendingLoopSeam = null;
        // The seam instant has passed: the pass the published clock has
        // shown until now ended, and `publishedBeat` below is the first
        // wrapped one. Counting here — not at the look-ahead seam
        // detection — keeps the count on the same page as the cursor a
        // reader sees beside it.
        playheadWrapCountRef.current += 1;
    }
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
