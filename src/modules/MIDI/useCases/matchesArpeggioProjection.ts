import { valuesEqual } from '#/utils/structuralEquality';

import { type MidiNote } from '../models/MidiNote';
import {
    type ArpeggioSettings,
    buildArpeggioStep,
    expandArpeggioPitches,
    listArpeggioStepBeats,
    orderArpeggioCycle,
    pairStepsWithPitches,
} from '../transformers/arpeggioSteps';

function isDrawnFrom(pitches: readonly number[], available: readonly number[]): boolean {
    const remaining = [...available];
    return pitches.every((pitch) => {
        const index = remaining.indexOf(pitch);
        if (index === -1) {
            return false;
        }
        remaining.splice(index, 1);
        return true;
    });
}

/**
 * Whether `result` is an arpeggio of `notes` under these settings, ignoring note ids. A `random`
 * shuffle keeps no seed, so its first cycle may be any draw from the expanded pitches and every
 * later step must repeat it.
 */
export function matchesArpeggioProjection({
    notes,
    result,
    ...settings
}: ArpeggioSettings & { notes: readonly MidiNote[]; result: readonly MidiNote[] }): boolean {
    const expandedPitches = expandArpeggioPitches(notes, settings.octaves);
    const beats = listArpeggioStepBeats(notes, settings.rate);
    if (expandedPitches.length === 0 || result.length !== beats.length) {
        return false;
    }
    let cycle: number[];
    if (settings.pattern === 'random') {
        cycle = result.slice(0, expandedPitches.length).map((note) => note.pitch);
        if (!isDrawnFrom(cycle, expandedPitches)) {
            return false;
        }
    } else {
        cycle = orderArpeggioCycle(settings.pattern, expandedPitches, undefined);
    }
    const steps = pairStepsWithPitches(beats, cycle);
    return result.every(({ id: _id, ...note }, stepIndex) => {
        const step = steps[stepIndex];
        return step !== undefined && valuesEqual(note, buildArpeggioStep(notes, settings, step.beat, step.pitch));
    });
}
