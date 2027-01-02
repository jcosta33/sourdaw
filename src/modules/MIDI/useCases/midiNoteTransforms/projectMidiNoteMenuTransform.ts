import { projectStore } from '#/modules/Project/stores';
import { quantizeMidiNoteToScale } from '#/utils/Music/MusicalScale';

import { type MidiNote } from '../../models/MidiNote';
import { humanizeMidiNotes } from '../../transformers/humanizeMidiNotes';
import { invertMidiNotes } from '../../transformers/invertMidiNotes';
import { quantizeMidiNoteLengths } from '../../transformers/quantizeMidiNoteLengths';
import { quantizeMidiNotes } from '../../transformers/quantizeMidiNotes';
import { retrogradeMidiNotes } from '../../transformers/retrogradeMidiNotes';
import { scaleMidiVelocities } from '../../transformers/scaleMidiVelocities';
import { setMidiVelocities } from '../../transformers/setMidiVelocities';
import { strumMidiNotes } from '../../transformers/strumMidiNotes';
import { transposeMidiNotes } from '../../transformers/transposeMidiNotes';

export type MidiNoteMenuTransform =
    | { kind: 'quantize'; gridSize: number; gridOriginBeat?: number }
    | { kind: 'quantize-length'; gridSize: number }
    | { kind: 'transpose'; semitones: number }
    | { kind: 'invert' }
    | { kind: 'retrograde' }
    | { kind: 'scale-velocity'; factor: number }
    | { kind: 'set-velocity'; velocity: number }
    | { kind: 'snap-scale' }
    | {
          kind: 'humanize';
          timingAmount: number;
          seed: number;
          velocityAmount?: number;
          selected?: boolean;
          contourOnsets?: ReadonlyMap<MidiNote, number>;
      }
    | { kind: 'strum'; direction: 'up' | 'down'; amount: number; soundingEndBeats: readonly number[] };

function projectHumanizeMenuNotes(
    notes: readonly MidiNote[],
    transform: Extract<MidiNoteMenuTransform, { kind: 'humanize' }>
): MidiNote[] {
    return humanizeMidiNotes({
        notes,
        timingAmount: transform.timingAmount,
        velocityAmount: transform.velocityAmount ?? transform.timingAmount,
        seed: transform.seed,
        noteIds: transform.selected ? notes.map((note) => note.id) : undefined,
        clampStart: transform.selected ? undefined : false,
        contourOnsets: transform.contourOnsets,
    });
}

/** Project the menu's existing note algorithms without writing the base clip store. */
export function projectMidiNoteMenuTransform(notes: readonly MidiNote[], transform: MidiNoteMenuTransform): MidiNote[] {
    switch (transform.kind) {
        case 'quantize':
            return quantizeMidiNotes({ notes, gridSize: transform.gridSize, gridOriginBeat: transform.gridOriginBeat });
        case 'quantize-length':
            return quantizeMidiNoteLengths({ notes, gridSize: transform.gridSize });
        case 'transpose':
            return transposeMidiNotes({ notes, semitones: transform.semitones });
        case 'invert':
            return invertMidiNotes(notes);
        case 'retrograde':
            return retrogradeMidiNotes(notes);
        case 'scale-velocity':
            return scaleMidiVelocities({ notes, factor: transform.factor });
        case 'set-velocity':
            return setMidiVelocities({ notes, velocity: transform.velocity });
        case 'snap-scale': {
            const project = projectStore.value;
            if (!project) {
                return notes.map((note) => Object.assign({}, note));
            }
            return notes.map((note) => ({
                ...note,
                pitch: quantizeMidiNoteToScale(note.pitch, project.keyRoot, project.scaleName),
            }));
        }
        case 'humanize':
            return projectHumanizeMenuNotes(notes, transform);
        case 'strum': {
            const delays = strumMidiNotes({
                notes,
                direction: transform.direction,
                amount: transform.amount,
                soundingEndBeats: transform.soundingEndBeats,
            });
            return notes.map((note, index) => ({ ...note, startBeat: note.startBeat + (delays[index] ?? 0) }));
        }
    }
    throw new Error('Unknown MIDI note transform');
}
