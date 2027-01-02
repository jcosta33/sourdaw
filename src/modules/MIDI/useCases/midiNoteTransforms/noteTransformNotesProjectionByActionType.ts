import { type AppAction, type AppActionType, type HandlerValidationContext } from '#/utils/handlerContract';

import { type MidiNote } from '../../models/MidiNote';
import { copyMidiArticulationsToNotes } from '../../transformers/copyMidiArticulationsToNotes';
import { humanizeMidiNotes } from '../../transformers/humanizeMidiNotes';
import { invertMidiNotes } from '../../transformers/invertMidiNotes';
import { mapMidiVelocitiesByCurve } from '../../transformers/mapMidiVelocitiesByCurve';
import { midiNotesEqual } from '../../transformers/midiNotesEqual';
import { quantizeMidiNoteLengths } from '../../transformers/quantizeMidiNoteLengths';
import { quantizeMidiNotes } from '../../transformers/quantizeMidiNotes';
import { retrogradeMidiNotes } from '../../transformers/retrogradeMidiNotes';
import { scaleMidiVelocities } from '../../transformers/scaleMidiVelocities';
import { setMidiVelocities } from '../../transformers/setMidiVelocities';
import { transposeMidiNotes } from '../../transformers/transposeMidiNotes';

import { projectShortMidiOverlapRemoval } from './projectShortMidiOverlapRemoval';
import { resolveMidiClipSongGridOrigin } from './resolveMidiClipSongGridOrigin';

type ActionOf<Type extends AppActionType> = Extract<AppAction, { type: Type }>;

type NoteTransformActionType =
    | 'quantizeNotes'
    | 'removeShortMidiOverlaps'
    | 'copyMidiArticulations'
    | 'quantizeNoteLengths'
    | 'transposeNotes'
    | 'humanizeNotes'
    | 'invertNotes'
    | 'retrogradeNotes'
    | 'scaleVelocities'
    | 'scaleAllVelocities'
    | 'setAllVelocities';

function projectScaleVelocities(action: ActionOf<'scaleVelocities'>, notesByClipId: Record<string, MidiNote[]>): void {
    const notes = notesByClipId[action.payload.clipId];
    if (!notes) {
        return;
    }
    const { curve, minVelocity = 1, maxVelocity = 127 } = action.payload;
    notesByClipId[action.payload.clipId] = mapMidiVelocitiesByCurve({ notes, curve, minVelocity, maxVelocity });
}

/** A humanize whose seed is not yet minted draws unpredictably, so it projects no change; its describe mints the seed first. */
function projectHumanizeNotes(action: ActionOf<'humanizeNotes'>, notesByClipId: Record<string, MidiNote[]>): void {
    const notes = notesByClipId[action.payload.clipId];
    const { amount: timingAmount, velocityAmount = timingAmount, seed, noteIds } = action.payload;
    if (!notes || seed === undefined) {
        return;
    }
    notesByClipId[action.payload.clipId] = humanizeMidiNotes({ notes, timingAmount, velocityAmount, seed, noteIds });
}

function projectTransposeNotes(action: ActionOf<'transposeNotes'>, notesByClipId: Record<string, MidiNote[]>): void {
    const notes = notesByClipId[action.payload.clipId];
    if (!notes) {
        return;
    }
    notesByClipId[action.payload.clipId] = transposeMidiNotes({
        notes,
        semitones: action.payload.semitones,
        noteIds: action.payload.noteIds,
    });
}

function projectQuantizeNotes(
    action: ActionOf<'quantizeNotes'>,
    notesByClipId: Record<string, MidiNote[]>,
    context?: HandlerValidationContext
): void {
    const notes = notesByClipId[action.payload.clipId];
    if (!notes) {
        return;
    }
    notesByClipId[action.payload.clipId] = quantizeMidiNotes({
        notes,
        gridSize: action.payload.gridSize,
        strength: action.payload.strength,
        swing: action.payload.swing,
        noteIds: action.payload.noteIds,
        gridOriginBeat: resolveMidiClipSongGridOrigin(action.payload.clipId, context),
    });
}

function projectQuantizeNoteLengths(
    action: ActionOf<'quantizeNoteLengths'>,
    notesByClipId: Record<string, MidiNote[]>
): void {
    const notes = notesByClipId[action.payload.clipId];
    if (!notes) {
        return;
    }
    notesByClipId[action.payload.clipId] = quantizeMidiNoteLengths({
        notes,
        gridSize: action.payload.gridSize,
        noteIds: action.payload.noteIds,
    });
}

function projectInvertNotes(action: ActionOf<'invertNotes'>, notesByClipId: Record<string, MidiNote[]>): void {
    const notes = notesByClipId[action.payload.clipId];
    if (!notes) {
        return;
    }
    notesByClipId[action.payload.clipId] = invertMidiNotes(notes);
}

function projectRetrogradeNotes(action: ActionOf<'retrogradeNotes'>, notesByClipId: Record<string, MidiNote[]>): void {
    const notes = notesByClipId[action.payload.clipId];
    if (!notes) {
        return;
    }
    notesByClipId[action.payload.clipId] = retrogradeMidiNotes(notes);
}

function projectScaleAllVelocities(
    action: ActionOf<'scaleAllVelocities'>,
    notesByClipId: Record<string, MidiNote[]>
): void {
    const notes = notesByClipId[action.payload.clipId];
    if (!notes) {
        return;
    }
    notesByClipId[action.payload.clipId] = scaleMidiVelocities({ notes, factor: action.payload.factor });
}

function projectSetAllVelocities(
    action: ActionOf<'setAllVelocities'>,
    notesByClipId: Record<string, MidiNote[]>
): void {
    const notes = notesByClipId[action.payload.clipId];
    if (!notes) {
        return;
    }
    notesByClipId[action.payload.clipId] = setMidiVelocities({ notes, velocity: action.payload.velocity });
}

function projectRemoveShortMidiOverlaps(
    action: ActionOf<'removeShortMidiOverlaps'>,
    notesByClipId: Record<string, MidiNote[]>
): void {
    const notes = notesByClipId[action.payload.clipId];
    if (!notes || !midiNotesEqual(notes, action.payload.expectedNotes)) {
        return;
    }
    const projected = projectShortMidiOverlapRemoval({
        notes,
        tempo: action.payload.expectedTempo,
        maximumOverlapMs: action.payload.maximumOverlapMs,
    });
    if (projected) {
        notesByClipId[action.payload.clipId] = projected.notes;
    }
}

function projectCopyMidiArticulations(
    action: ActionOf<'copyMidiArticulations'>,
    notesByClipId: Record<string, MidiNote[]>
): void {
    const { sourceClipId, targetClipId, expectedSourceNotes, expectedTargetNotes, notePairs } = action.payload;
    const sourceNotes = notesByClipId[sourceClipId];
    const targetNotes = notesByClipId[targetClipId];
    if (
        !sourceNotes ||
        !targetNotes ||
        !midiNotesEqual(sourceNotes, expectedSourceNotes) ||
        !midiNotesEqual(targetNotes, expectedTargetNotes)
    ) {
        return;
    }
    const nextTargetNotes = copyMidiArticulationsToNotes({ sourceNotes, targetNotes, notePairs });
    if (nextTargetNotes) {
        notesByClipId[targetClipId] = nextTargetNotes;
    }
}

export const noteTransformNotesProjectionByActionType: {
    readonly [Type in NoteTransformActionType]: (
        action: ActionOf<Type>,
        notesByClipId: Record<string, MidiNote[]>,
        context?: HandlerValidationContext
    ) => void;
} = {
    quantizeNotes: projectQuantizeNotes,
    removeShortMidiOverlaps: projectRemoveShortMidiOverlaps,
    copyMidiArticulations: projectCopyMidiArticulations,
    quantizeNoteLengths: projectQuantizeNoteLengths,
    transposeNotes: projectTransposeNotes,
    humanizeNotes: projectHumanizeNotes,
    invertNotes: projectInvertNotes,
    retrogradeNotes: projectRetrogradeNotes,
    scaleVelocities: projectScaleVelocities,
    scaleAllVelocities: projectScaleAllVelocities,
    setAllVelocities: projectSetAllVelocities,
};
