import { type ProjectContext } from '../../../models/ProjectContext';

import { getCancellationCues } from './getCancellationCues';
import { getRetractionCues } from './getRetractionCues';
import { maskChordPrompt } from './maskChordPrompt';
import { opensAChordWordAdd } from './opensAChordWordAdd';
import { splitChordSegmentSpans } from './splitChordSegmentSpans';

/**
 * The commands that write notes, MIDI or free text. A plan holding one may be playing the chord out as MIDI
 * notes, or may be quoting the request's chord words into a track's text notes.
 */
const NOTE_WRITING_COMMANDS: ReadonlySet<string> = new Set([
    'addNotes',
    'editMidiNotes',
    'arpeggiate',
    'setTrackNotes',
]);

/**
 * Whether the prompt asks for a chord the plan leaves out: the plan writes no notes, the prompt takes nothing
 * back, and a segment of it opens a worded chord add. A refusal here rejects the whole batch, so every other
 * wording is an accepted miss.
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
    const masked = maskChordPrompt(prompt, context);
    if (getRetractionCues(masked.toLowerCase()).length > 0) {
        return false;
    }
    // The match runs past the segment, since "C, F and G chords" spans several.
    return splitChordSegmentSpans(masked).some((span) => opensAChordWordAdd(masked.slice(span.start)));
}
