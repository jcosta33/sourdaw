import { projectFrozenMidiTakeWindow } from '#/modules/MIDI/stores';
import { projectClipMidiEvents, projectCommittedGroove } from '#/modules/MIDI/useCases';
import { isBeatInClipLoopWindow } from '#/utils/clipLoopOrigin';

import { lowerBoundMidiNoteStart } from '../../services/midiNoteBounds';

import { getScheduledMidiNoteIndex, type ScheduledMidiNote } from './getScheduledMidiNoteIndex';
import {
    type ClipPlanData,
    type IterationState,
    type MidiWindowTrackPlannerInput,
    type PlannerNote,
    type ProjectedNote,
} from './midiWindowTrackPlanTypes';
import { selectMidiNotesForLoopWindow } from './selectMidiNotesForLoopWindow';

// Clip and sequencer groove each move a note by at most 0.25 beats, so one beat
// is twice their combined legal displacement and cannot discard a note that
// either groove stage could move into the current scheduler grain.
const MIDI_NOTE_GROOVE_LOOKAROUND_BEATS = 1;

type SelectMidiNotesForSchedulerWindowInput = {
    notes: readonly ScheduledMidiNote[];
    iterationStartBeat: number;
    midiOffsetBeats: number;
    fromBeat: number;
    toBeat: number;
};

type AdmittedOnOwnedBeatInput = {
    input: MidiWindowTrackPlannerInput;
    notesAreAbsolute: boolean;
    isTrackScopedYeastNote: boolean;
};

function noteOrder(orderByNote: ReadonlyMap<ScheduledMidiNote, number>, note: ScheduledMidiNote): number {
    return orderByNote.get(note) ?? 0;
}

function selectMidiNotesForSchedulerWindow({
    notes,
    iterationStartBeat,
    midiOffsetBeats,
    fromBeat,
    toBeat,
}: SelectMidiNotesForSchedulerWindowInput): readonly ScheduledMidiNote[] {
    const { maxDurationBeats, orderByNote, sortedNotes } = getScheduledMidiNoteIndex(notes);
    const schedulesClipBoundary = iterationStartBeat >= fromBeat && iterationStartBeat < toBeat;
    const leadingIntervalLookbehindBeats = schedulesClipBoundary ? maxDurationBeats : 0;
    const sourceStartBeat =
        fromBeat -
        iterationStartBeat +
        midiOffsetBeats -
        MIDI_NOTE_GROOVE_LOOKAROUND_BEATS -
        leadingIntervalLookbehindBeats;
    const sourceEndBeat = toBeat - iterationStartBeat + midiOffsetBeats + MIDI_NOTE_GROOVE_LOOKAROUND_BEATS;
    const startIndex = lowerBoundMidiNoteStart(sortedNotes, sourceStartBeat);
    const endIndex = lowerBoundMidiNoteStart(sortedNotes, sourceEndBeat);
    const candidates = sortedNotes.slice(startIndex, endIndex);
    candidates.sort((left, right) => noteOrder(orderByNote, left) - noteOrder(orderByNote, right));
    return candidates;
}

// #5198 — the per-note admission reads the same grooved figure the projection
// windows on: the committed clip groove displaces the stored start BEFORE the
// loop window is tested (`getGrooveProjection`'s order), so a groove carrying a
// note across a bound flips it on the live and offline twins together. The row
// handed on stays the stored note — the projection applies the groove itself;
// this test never displaces it.
function passesClipLoopAdmission(data: ClipPlanData, note: PlannerNote): boolean {
    const [groovedNote] = projectCommittedGroove({
        events: [note],
        consumerType: 'clip',
        consumerId: data.clip.id,
    });
    if (!groovedNote) {
        return false;
    }
    return isBeatInClipLoopWindow({
        relativeBeat: groovedNote.startBeat - data.clipMidiOffset,
        startBeat: data.clip.startBeat,
        loopOriginBeat: data.clip.loopOriginBeat,
        loopLengthBeats: data.loopLen,
        loopEnabled: data.clip.loopEnabled ?? false,
    });
}

// #4910 — a live Yeast source note is owned once, by processLiveYeastTrackBlock's
// block windows, at its audible beat before the sequencer groove displaces it.
// Re-testing the projected start dropped notes ownership had already admitted
// whenever the displacement crossed a window edge — or a looped iteration head,
// which the projection re-anchors a full loop away — so this population is
// admitted on the owned coordinate and the displaced start schedules where it
// lands, the same post-admission treatment swing gets. Every other path's
// selector only pre-selects groove-slack candidates; the projected-start test is
// their real ownership and keeps the exact window semantics.
function isAdmittedOnOwnedBeat({
    input,
    notesAreAbsolute,
    isTrackScopedYeastNote,
}: AdmittedOnOwnedBeatInput): boolean {
    return input.hasYeastTransform && notesAreAbsolute && !isTrackScopedYeastNote;
}

function projectCandidateNotes({
    data,
    iterationState,
    note,
}: {
    data: ClipPlanData;
    iterationState: IterationState;
    note: PlannerNote;
}): readonly ProjectedNote[] {
    const frozenSource = data.frozenSource;
    let clipId: string;
    if (frozenSource) {
        clipId = frozenSource.sourceClipId;
    } else {
        clipId = data.clip.id;
    }
    let clipEndBeat: number;
    if (iterationState.frozenRepeat) {
        clipEndBeat = Math.min(data.clip.endBeat, iterationState.frozenRepeat.endBeat);
    } else {
        clipEndBeat = data.clip.endBeat;
    }
    let loopLengthBeats: number;
    if (iterationState.frozenRepeat) {
        loopLengthBeats = iterationState.frozenRepeat.strideBeats;
    } else {
        loopLengthBeats = data.loopLen;
    }
    let loopEnabled: boolean;
    if (frozenSource) {
        loopEnabled = false;
    } else {
        loopEnabled = data.clip.loopEnabled ?? false;
    }
    return projectClipMidiEvents({
        events: [note],
        clipId,
        clipStartBeat: data.clip.startBeat,
        clipEndBeat,
        iterationStartBeat: iterationState.iterationStart,
        loopLengthBeats,
        midiOffsetBeats: data.clipMidiOffset,
        loopEnabled,
        loopOriginBeat: data.clip.loopOriginBeat,
        clipGrooveAlreadyApplied: iterationState.notesAreAbsolute,
        eventsAreAbsolute: iterationState.notesAreAbsolute,
    });
}

function applyPassMidiFx(
    input: MidiWindowTrackPlannerInput,
    data: ClipPlanData,
    iterationState: IterationState,
    notes: readonly ScheduledMidiNote[]
): readonly ScheduledMidiNote[] {
    let relativeOccurrenceIndex: number | undefined;
    if (data.frozenSource !== undefined) {
        relativeOccurrenceIndex = iterationState.iter;
    }
    return input.midiFxWindow({
        track: input.track,
        clip: data.clip,
        midiState: input.midiState,
        notes,
        absoluteOccurrenceIndex: iterationState.absoluteOccurrenceIndex,
        relativeOccurrenceIndex,
    });
}

function selectIterationNotes(
    input: MidiWindowTrackPlannerInput,
    data: ClipPlanData,
    iterationState: IterationState
): readonly PlannerNote[] {
    if (input.hasYeastTransform) {
        return input.liveYeastNotesByRoute.get(iterationState.yeastRouteId) ?? [];
    }
    const frozenSource = data.frozenSource;
    if (frozenSource) {
        const window = projectFrozenMidiTakeWindow({
            source: frozenSource,
            fragment: data.clip,
            recordingPassIndex: data.clip.midiTakeRecordingPassIndex,
            absoluteOccurrenceIndex: iterationState.iter,
            fromBeat: data.clip.startBeat,
            toBeat: data.clip.endBeat,
        });
        if (!window) {
            throw new Error('Invalid frozen MIDI take window');
        }
        return applyPassMidiFx(input, data, iterationState, window.notes).flatMap((note) =>
            projectCommittedGroove({
                events: [note],
                consumerType: 'clip',
                consumerId: frozenSource.sourceClipId,
            }).filter(
                (grooved) =>
                    grooved.startBeat >= input.fromBeat - MIDI_NOTE_GROOVE_LOOKAROUND_BEATS &&
                    grooved.startBeat < input.toBeat + MIDI_NOTE_GROOVE_LOOKAROUND_BEATS
            )
        );
    }
    if (data.clip.loopEnabled) {
        return selectMidiNotesForLoopWindow({
            notes: applyPassMidiFx(input, data, iterationState, data.notes),
            iterationStartBeat: iterationState.iterationStart,
            loopLengthBeats: data.loopLen,
            midiOffsetBeats: data.clipMidiOffset,
            fromBeat: input.fromBeat,
            toBeat: input.toBeat,
            // The window start IS the high-water mark here; the loop selector
            // keeps the two separate for its own callers.
            lastScheduledBeat: input.fromBeat,
            grooveLookaroundBeats: MIDI_NOTE_GROOVE_LOOKAROUND_BEATS,
            // The same anchored window the per-note admission below tests: a
            // leftward trim lifts the window ceiling above the loop length, and
            // the generator must still offer that material (#5198).
            clipStartBeat: data.clip.startBeat,
            loopOriginBeat: data.clip.loopOriginBeat,
            loopEnabled: true,
            // The admission reads the clip's committed groove, the same figure
            // the projection windows on (#5198 review).
            clipId: data.clip.id,
        });
    }
    return selectMidiNotesForSchedulerWindow({
        notes: applyPassMidiFx(input, data, iterationState, data.notes),
        iterationStartBeat: iterationState.iterationStart,
        midiOffsetBeats: data.clipMidiOffset,
        fromBeat: input.fromBeat,
        toBeat: input.toBeat,
    });
}

export function createMidiWindowNoteSelection() {
    return {
        MIDI_NOTE_GROOVE_LOOKAROUND_BEATS,
        passesClipLoopAdmission,
        isAdmittedOnOwnedBeat,
        projectCandidateNotes,
        selectIterationNotes,
    };
}
