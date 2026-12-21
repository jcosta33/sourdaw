import { type ProjectContext } from '../../../models/ProjectContext';

import { getCancellationCues } from './getCancellationCues';
import { maskChordPrompt } from './maskChordPrompt';
import { maskMidiTransformPhrases } from './maskMidiTransformPhrases';
import { opensAChordWordAdd } from './opensAChordWordAdd';
import { splitChordSegmentSpans } from './splitChordSegmentSpans';

/** The commands that write MIDI notes: a plan holding one may be playing the chord out as notes. */
const NOTE_WRITING_COMMANDS: ReadonlySet<string> = new Set(['addNotes', 'editMidiNotes', 'arpeggiate']);

/**
 * Whether the prompt asks for a chord the plan leaves out: the plan writes no notes, the prompt takes nothing
 * back, and a segment of it opens a worded chord add. A refusal here rejects the whole batch, so every other
 * wording is an accepted miss. A segment after a colon is free text, such as a track's notes.
 */
export function promptRequestsChords(
    prompt: string,
    context: ProjectContext,
    plannedActionNames: readonly string[]
): boolean {
    if (plannedActionNames.some((name) => NOTE_WRITING_COMMANDS.has(name))) {
        return false;
    }
    if (getCancellationCues(prompt.toLowerCase()).length > 0) {
        return false;
    }
    const masked = maskMidiTransformPhrases(maskChordPrompt(prompt, context));
    return splitChordSegmentSpans(masked).some((span) => {
        const isFreeText = masked.slice(0, span.start).trimEnd().endsWith(':');
        // The match runs past the segment, since "C, F and G chords" spans several.
        return !isFreeText && opensAChordWordAdd(masked.slice(span.start));
    });
}
