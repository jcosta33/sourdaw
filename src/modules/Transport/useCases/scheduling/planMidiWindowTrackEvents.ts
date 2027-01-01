import { getCompensationDelay, getCurrentTime, startNoteExpression } from '#/modules/AudioEngine/useCases';
import { frozenMidiTakeRepeats, selectMidiNotesForRecordingPass } from '#/modules/MIDI/stores';
import {
    getChordAtBeat,
    resolveMidiNoteArticulationId,
    shouldPlayMidiEvent,
    transposeForChordTrack,
} from '#/modules/MIDI/useCases';
import { resolveClipLoopPassGrid } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { beatToSamples } from '../../models/TempoMap';
import { getScheduledIterationRange, getSourceOccurrenceOffset } from '../../services/midiSchedulerWindowGeometry';

import { createMidiWindowNoteSelection } from './createMidiWindowNoteSelection';
import { type ScheduledMidiNote } from './getScheduledMidiNoteIndex';
import {
    type CandidateState,
    type ChannelBendMoves,
    type ClipPlanData,
    type FrozenRepeat,
    type IterationState,
    type LoopPassGrid,
    type MidiProjectedNoteAdmission,
    type MidiWindowClip,
    type MidiWindowTrackPlanner,
    type MidiWindowTrackPlannerInput,
    type PlannedMidiCandidate,
    type PlannedMidiClip,
    type PlannedMidiIteration,
    type PlannedMidiNote,
    type PlannedNoteBase,
    type PlannedTiming,
    type PlannerNote,
    type ProjectedNote,
    type ScheduledIterationRange,
    type WorkletEmissionPlan,
} from './midiWindowTrackPlanTypes';
import { type MidiNoteRoute, type WorkletSynthRoute } from './resolveMidiTrackPlayback';

const noteSelection = createMidiWindowNoteSelection();

function buildClipLoopPlan(
    input: MidiWindowTrackPlannerInput,
    data: {
        clip: MidiWindowClip;
        frozenSource: MidiWindowClip['midiTakeSource'];
        clipMidiOffset: number;
    }
): {
    loopLen: number;
    loopPassGrid: LoopPassGrid;
    frozenRepeats: readonly FrozenRepeat[];
    firstFrozenRepeatIndex: number;
    scheduledIterationRange: ScheduledIterationRange;
    sourceOccurrenceOffset: number;
} {
    const { clip, frozenSource } = data;
    const clipVisualLength = clip.endBeat - clip.startBeat;
    const loopProjection = projectClipLoopExpansion({
        clipDurationBeats: clipVisualLength,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: clip.loopEnabled ?? false,
    });
    const loopLen = loopProjection.loopLengthBeats;
    let loopEnabledForGrid = false;
    if (!frozenSource) {
        loopEnabledForGrid = clip.loopEnabled ?? false;
    }
    // A frozen take repeats on its own grid; every other looping clip passes
    // on the seams its loop anchor laid down.
    const loopPassGrid = resolveClipLoopPassGrid({
        startBeat: clip.startBeat,
        endBeat: clip.endBeat,
        loopOriginBeat: clip.loopOriginBeat,
        loopEnabled: loopEnabledForGrid,
        loopLengthBeats: loopLen,
        iterationCount: loopProjection.iterationCount,
    });
    let frozenRepeats: readonly FrozenRepeat[] = [];
    if (frozenSource) {
        frozenRepeats = frozenMidiTakeRepeats(
            frozenSource,
            clip,
            input.fromBeat - noteSelection.MIDI_NOTE_GROOVE_LOOKAROUND_BEATS,
            Math.min(clip.endBeat, input.toBeat + noteSelection.MIDI_NOTE_GROOVE_LOOKAROUND_BEATS)
        );
    }
    const firstFrozenRepeatIndex = frozenRepeats[0]?.absoluteOccurrenceIndex ?? 0;
    let scheduledIterationRange: ScheduledIterationRange;
    if (frozenSource) {
        scheduledIterationRange = {
            startIndex: firstFrozenRepeatIndex,
            endIndex: firstFrozenRepeatIndex + frozenRepeats.length,
        };
    } else {
        scheduledIterationRange = getScheduledIterationRange({
            clipStartBeat: loopPassGrid.firstPassStartBeat,
            fromBeat: input.fromBeat,
            iterationCount: loopPassGrid.passCount,
            loopEnabled: clip.loopEnabled ?? false,
            loopLengthBeats: loopLen,
            toBeat: input.toBeat,
        });
    }
    const sourceOccurrenceOffset =
        getSourceOccurrenceOffset({
            sourceStartBeat: clip.sourceStartBeat,
            segmentStartBeat: clip.startBeat,
            loopLength: loopLen,
            loopEnabled: clip.loopEnabled ?? false,
        }) + loopPassGrid.passesAheadOfAnchor;
    return {
        loopLen,
        loopPassGrid,
        frozenRepeats,
        firstFrozenRepeatIndex,
        scheduledIterationRange,
        sourceOccurrenceOffset,
    };
}

function buildClipPlanData(input: MidiWindowTrackPlannerInput, clip: MidiWindowClip): ClipPlanData {
    // A clip with no note list plays no notes; its stored controllers still play.
    const frozenSource = clip.midiTakeSource;
    let notes: readonly ScheduledMidiNote[];
    if (frozenSource) {
        notes = [];
    } else {
        notes = selectMidiNotesForRecordingPass(
            input.midiState.notesByClipId[clip.id] ?? [],
            clip.midiTakeRecordingPassIndex
        );
    }
    let clipMidiOffset: number;
    if (frozenSource) {
        clipMidiOffset = 0;
    } else {
        clipMidiOffset = clip.midiOffsetBeats ?? 0;
    }
    const loopPlan = buildClipLoopPlan(input, { clip, frozenSource, clipMidiOffset });
    const compensation = getCompensationDelay(input.instrumentTrack.id);
    const sr = input.clock.sampleRate();
    const accumulatedSamples = input.clock.accumulatedSamples(sr);
    const clockFloorFrame = input.clock.clockFloorFrame(input.clockFloorBeat);
    return {
        clip,
        frozenSource,
        notes,
        clipMidiOffset,
        loopLen: loopPlan.loopLen,
        loopPassGrid: loopPlan.loopPassGrid,
        frozenRepeats: loopPlan.frozenRepeats,
        firstFrozenRepeatIndex: loopPlan.firstFrozenRepeatIndex,
        scheduledIterationRange: loopPlan.scheduledIterationRange,
        sourceOccurrenceOffset: loopPlan.sourceOccurrenceOffset,
        compensation,
        sr,
        accumulatedSamples,
        clockFloorFrame,
    };
}

function planCandidateUnit(
    input: MidiWindowTrackPlannerInput,
    data: ClipPlanData,
    iterationState: IterationState,
    note: PlannerNote
): PlannedMidiCandidate | null {
    const isTrackScopedYeastNote = input.trackScopedYeastNoteIds.has(note.id);
    if (!iterationState.notesAreAbsolute && !noteSelection.passesClipLoopAdmission(data, note)) {
        return null;
    }
    const admittedOnOwnedBeat = noteSelection.isAdmittedOnOwnedBeat({
        input,
        notesAreAbsolute: iterationState.notesAreAbsolute,
        isTrackScopedYeastNote,
    });
    if (admittedOnOwnedBeat && (note.startBeat < input.fromBeat || note.startBeat >= input.toBeat)) {
        return null;
    }
    let projectedNotes: readonly ProjectedNote[];
    if (isTrackScopedYeastNote) {
        projectedNotes = [note];
    } else {
        projectedNotes = noteSelection.projectCandidateNotes({ data, iterationState, note });
    }
    const state: CandidateState = { note, isTrackScopedYeastNote, admittedOnOwnedBeat };
    return {
        projectedNotes,
        admitProjected(projectedNote) {
            return admitProjectedUnit(input, data, state, projectedNote);
        },
        planAdmitted(admission) {
            return planAdmittedUnit(input, data, iterationState, admission);
        },
    };
}

function planIterationUnit(
    input: MidiWindowTrackPlannerInput,
    data: ClipPlanData,
    iteration: number
): PlannedMidiIteration {
    // A frozen take counts its occurrences on its own grid, as live does.
    const absoluteOccurrenceIndex = data.sourceOccurrenceOffset + iteration;
    const frozenRepeat = data.frozenRepeats[iteration - data.firstFrozenRepeatIndex];
    if (data.frozenSource && !frozenRepeat) {
        throw new Error('Invalid frozen MIDI take repeat');
    }
    let iterationStart: number;
    if (frozenRepeat) {
        iterationStart = frozenRepeat.startBeat;
    } else {
        iterationStart = data.loopPassGrid.firstPassStartBeat + iteration * data.loopLen;
    }
    const yeastRouteId = `live-yeast:${input.track.id}:${data.clip.id}:${absoluteOccurrenceIndex}`;
    const notesAreAbsolute = input.hasYeastTransform || data.frozenSource !== undefined;
    const iterationState: IterationState = {
        iter: iteration,
        absoluteOccurrenceIndex,
        frozenRepeat,
        iterationStart,
        yeastRouteId,
        notesAreAbsolute,
    };
    const notes = noteSelection.selectIterationNotes(input, data, iterationState);
    return {
        notes,
        planCandidate(note) {
            return planCandidateUnit(input, data, iterationState, note);
        },
    };
}

function planClipUnit(input: MidiWindowTrackPlannerInput, clip: MidiWindowClip): PlannedMidiClip {
    const data = buildClipPlanData(input, clip);
    return {
        startIndex: data.scheduledIterationRange.startIndex,
        endIndex: data.scheduledIterationRange.endIndex,
        planIteration(iteration) {
            return planIterationUnit(input, data, iteration);
        },
    };
}

function admitProjectedUnit(
    input: MidiWindowTrackPlannerInput,
    data: ClipPlanData,
    state: CandidateState,
    projectedNote: ProjectedNote
): MidiProjectedNoteAdmission | null {
    const unswungStartBeat = projectedNote.startBeat;
    let swingOffsetBeats = 0;
    if (input.route.admissionSwingOffsetBeats) {
        swingOffsetBeats = input.route.admissionSwingOffsetBeats(unswungStartBeat);
    }
    const noteStartBeat = unswungStartBeat + swingOffsetBeats;
    if (unswungStartBeat < input.rawSegmentFloorBeat) {
        return null;
    }
    const audibleOnsetFrame = input.clock.sampleFrameAtBeatOnTrack(input.instrumentTrack.id)(noteStartBeat);
    if (audibleOnsetFrame < data.clockFloorFrame) {
        return null;
    }
    // #4910 admitted the note on its owned coordinate, so its segments schedule
    // where the projection lands them — a groove displacement past `toBeat`
    // included. Every other note belongs to this window's own half-open beat
    // range.
    if (!state.admittedOnOwnedBeat && (unswungStartBeat < input.fromBeat || unswungStartBeat >= input.toBeat)) {
        return null;
    }
    return {
        note: state.note,
        isTrackScopedYeastNote: state.isTrackScopedYeastNote,
        projectedNote,
        unswungStartBeat,
        swingOffsetBeats,
        noteStartBeat,
    };
}

function followsChordTrack(input: MidiWindowTrackPlannerInput): boolean {
    if (!input.track.followChordTrack) {
        return false;
    }
    return input.route.chordTranspositionAllowed;
}

function placePlannedTiming({
    input,
    data,
    iterationState,
    admission,
    pitch,
}: {
    input: MidiWindowTrackPlannerInput;
    data: ClipPlanData;
    iterationState: IterationState;
    admission: MidiProjectedNoteAdmission;
    pitch: number;
}): PlannedTiming {
    const clip = data.clip;
    let iterationEndBeat: number;
    if (iterationState.frozenRepeat) {
        iterationEndBeat = Math.min(iterationState.frozenRepeat.endBeat, clip.endBeat);
    } else {
        iterationEndBeat = Math.min(iterationState.iterationStart + data.loopLen, clip.endBeat);
    }
    let unswungEndBeat: number;
    if (admission.isTrackScopedYeastNote) {
        unswungEndBeat = Math.min(admission.unswungStartBeat + admission.projectedNote.duration, iterationEndBeat);
    } else {
        unswungEndBeat = admission.unswungStartBeat + admission.projectedNote.duration;
    }
    const noteEndBeat = unswungEndBeat + admission.swingOffsetBeats;
    const noteStartSamples = beatToSamples(input.changes, admission.noteStartBeat, input.transport.tempo, data.sr);
    const noteEndSamples = beatToSamples(input.changes, noteEndBeat, input.transport.tempo, data.sr);
    const { time, sampleFrame } = input.clock.placeSamplesOnClock({
        startSamples: noteStartSamples,
        accumulatedSamples: data.accumulatedSamples,
        sampleRate: data.sr,
        compensation: data.compensation,
        currentTime: input.eventSchedulingAnchor,
    });
    const durationSamples = noteEndSamples - noteStartSamples;
    const duration = durationSamples / data.sr;
    // The release is placed on the clock exactly as the start and a stored
    // controller are, not as the start frame plus a length: rounding the start
    // and adding the length can land a frame away from rounding the end, and a
    // pedal on the beat a note ends would then miss its own release.
    const endSampleFrame = input.clock.placeSamplesOnClock({
        startSamples: noteEndSamples,
        accumulatedSamples: data.accumulatedSamples,
        sampleRate: data.sr,
        compensation: data.compensation,
        currentTime: input.eventSchedulingAnchor,
    }).sampleFrame;
    let noteGain: number;
    if (admission.isTrackScopedYeastNote) {
        noteGain = 1;
    } else {
        noteGain = clip.gain;
    }
    return {
        pitch,
        noteEndBeat,
        time,
        duration,
        durationSamples,
        sampleFrame,
        endSampleFrame,
        noteGain,
    };
}

function planWorkletEmission({
    input,
    admission,
    worklet,
    channelBendEligible,
    timing,
}: {
    input: MidiWindowTrackPlannerInput;
    admission: MidiProjectedNoteAdmission;
    worklet: WorkletSynthRoute;
    channelBendEligible: boolean;
    timing: PlannedTiming;
}): WorkletEmissionPlan {
    const noteChannel = admission.note.channel ?? 0;
    const articulationId = resolveMidiNoteArticulationId({
        deviceType: worklet.device.type,
        articulation: admission.projectedNote.articulation,
    });
    let trackBend: ChannelBendMoves | undefined;
    if (channelBendEligible) {
        trackBend = input.readChannelBend();
    }
    // The recorded curves are placed through the clock the note's own start and
    // release used, from the note's uncut start, so a curve keeps its place in
    // a moved or cut note. The note is kept (`holdNoteExpression`) and the
    // window posts the changes that fall in it once its notes are all started;
    // later windows post the rest.
    //
    // The track's channel bend moves the note too: the instrument is told what
    // a live channel bend tells it, and only when it sounds a bend at all. A
    // note struck under a bend starts with the one in force; the moves that
    // follow come from the clips as they stand in the window that plays them.
    let startExpression: ReturnType<typeof startNoteExpression> | undefined;
    if (admission.note.expression || trackBend) {
        // Later windows place its changes through this same clock, frozen at the time it started.
        const noteClockTime = input.eventSchedulingAnchor ?? getCurrentTime();
        startExpression = startNoteExpression({
            note: admission.note,
            channelBend: trackBend,
            startBeat: admission.noteStartBeat,
            beatsIntoNote: admission.projectedNote.beatsIntoNote,
            recordedOwnBendBeat: admission.note.recordedOwnBendBeat,
            releaseFrame: timing.endSampleFrame,
            frameAtBeat: input.clock.sampleFrameAtBeatOnTrack(input.instrumentTrack.id, noteClockTime),
        });
    }
    return {
        scaledVelocity: worklet.entry.scaleVelocity(admission.projectedNote.velocity),
        noteChannel,
        articulationId,
        mpe: input.resolveScheduledMpeParams(admission.note),
        startExpression,
        followsChannelBend: trackBend !== undefined,
    };
}

function buildPlannedEvent({
    input,
    route,
    admission,
    timing,
}: {
    input: MidiWindowTrackPlannerInput;
    route: MidiNoteRoute;
    admission: MidiProjectedNoteAdmission;
    timing: PlannedTiming;
}): PlannedMidiNote | null {
    const base: PlannedNoteBase = {
        noteId: admission.note.id,
        pitch: timing.pitch,
        velocity: admission.projectedNote.velocity,
        noteStartBeat: admission.noteStartBeat,
        noteEndBeat: timing.noteEndBeat,
        time: timing.time,
        duration: timing.duration,
        durationSamples: timing.durationSamples,
        sampleFrame: timing.sampleFrame,
        endSampleFrame: timing.endSampleFrame,
        noteGain: timing.noteGain,
    };
    switch (route.family) {
        case 'silent':
            return null;
        case 'withheld':
            return null;
        case 'toaster':
            return { ...base, family: 'toaster', toaster: route.toaster };
        case 'drumKitDef':
            return { ...base, family: 'drumKitDef', kitDef: route.kitDef, drumKitGain: route.drumKitGain };
        case 'drumKit':
            return { ...base, family: 'drumKit', kit: route.kit, drumKitGain: route.drumKitGain };
        case 'workletSynth':
            return {
                ...base,
                family: 'workletSynth',
                worklet: route.worklet,
                receiverId: route.playbackReceiverId,
                ...planWorkletEmission({
                    input,
                    admission,
                    worklet: route.worklet,
                    channelBendEligible: route.channelBendEligible,
                    timing,
                }),
            };
        case 'faust':
            return { ...base, family: 'faust', faustDevice: route.faustDevice, voicesNote: route.faustVoicesNote };
        case 'builtin':
            return {
                ...base,
                family: 'builtin',
                mpe: input.resolveScheduledMpeParams(admission.note),
                synthParams: route.synthParams,
            };
    }
    const unhandled: never = route;
    throw new Error(`Unhandled MIDI route family: ${JSON.stringify(unhandled)}`);
}

function planAdmittedUnit(
    input: MidiWindowTrackPlannerInput,
    data: ClipPlanData,
    iterationState: IterationState,
    admission: MidiProjectedNoteAdmission
): PlannedMidiNote | null {
    const note = admission.note;
    if (!input.hasYeastTransform) {
        const shouldPlay = shouldPlayMidiEvent({
            projectProbabilitySeed: input.midiState.probabilitySeed,
            clipId: data.frozenSource?.sourceClipId ?? data.clip.id,
            eventId: note.id,
            absoluteOccurrenceIndex: iterationState.absoluteOccurrenceIndex,
            probabilityPercent: note.probability ?? 100,
        });
        if (!shouldPlay) {
            return null;
        }
    }
    let pitch = note.pitch;
    if (followsChordTrack(input)) {
        const refChord = getChordAtBeat(data.clip.startBeat);
        const targetChord = getChordAtBeat(admission.noteStartBeat);
        pitch = transposeForChordTrack(pitch, refChord, targetChord);
    }
    const timing = placePlannedTiming({ input, data, iterationState, admission, pitch });
    const route = input.route;
    if (route.family === 'silent' || route.family === 'withheld') {
        return null;
    }
    // A note of no samples is not played, as the export skips a note of no
    // duration. Posting it would put its release on its own start frame, where
    // it would cut a different note of the same pitch struck there; the sliver
    // a looped clip's pass wrap re-anchors onto a pass head is the usual case.
    // Only this path is skipped: its release is a message that can collide,
    // while a built-in synth voice or a drum hit of no length has nothing to
    // cut.
    if (route.family === 'workletSynth' && timing.durationSamples <= 0) {
        return null;
    }
    return buildPlannedEvent({ input, route: input.route, admission, timing });
}

/**
 * Plans the notes one scheduler window's track emits, from its clips, passes,
 * MIDI FX and projections to the scheduled records the emitter performs. It is
 * pure: no queue, engine or cancellation state lives here. The runner drives its
 * per-clip, per-iteration, per-note and per-projected-note operations, so the
 * original check-plan-emit interleaving and half-open window rules stay on the
 * runner's own loop levels.
 */
export function createMidiWindowTrackPlanner(input: MidiWindowTrackPlannerInput): MidiWindowTrackPlanner {
    return {
        planClip(clip) {
            return planClipUnit(input, clip);
        },
    };
}
