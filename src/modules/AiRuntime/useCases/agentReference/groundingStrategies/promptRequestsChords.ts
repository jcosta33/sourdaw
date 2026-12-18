import { type ProjectContext } from '../../../models/ProjectContext';

import { REQUEST_VERB } from './chordRequestVerbs';
import { CHORD_WITHDRAWN_REASON } from './chordResidue';
import { getCancellationCues } from './getCancellationCues';
import { hasBareRootPosition } from './hasBareRootPosition';
import { isNegatedBefore } from './isNegatedBefore';
import { isOwnedByOtherCommand } from './isOwnedByOtherCommand';
import { maskChordPrompt } from './maskChordPrompt';
import { maskMidiTransformPhrases } from './maskMidiTransformPhrases';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { namesChordOutright } from './namesChordOutright';
import { opensAChordAdd } from './opensAChordAdd';
import { readChordList } from './readChordList';
import { splitChordClauses } from './splitChordClauses';
import { splitChordSegmentSpans } from './splitChordSegmentSpans';

/**
 * A naming phrase ("named Chords", "titled Am7"): a naming word and the token it introduces. The omission
 * detector drops it from a segment's text before it reads chord vocabulary, because a stated name is a label
 * and never a chord request ("a track named Chords", "add C4 ... named G"). It lives here alone: the check
 * for a chord beside another command keeps the name in view, since a name can hide a chord there, and the
 * detector is best-effort, so a chord request worded inside a name is an accepted miss.
 */
const NAMING_PHRASE = /\b(?:named|called|titled)\s+\S+/gi;

/**
 * Whether a cancellation or a negation right before the segment's verb withdraws the chord it names. A
 * correction cue ("oops", "no wait", "just kidding") may replace the chord's place but withdraws nothing, so
 * the request stands and the plan must answer it.
 */
function isWithdrawn(segment: string): boolean {
    if (getCancellationCues(segment.toLowerCase()).length > 0) {
        return true;
    }
    const verb = REQUEST_VERB.exec(segment);
    return verb !== null && isNegatedBefore(segment.slice(0, verb.index));
}

/**
 * Whether the prompt asks for at least one chord to be added: a read list, a chord clause nothing negates,
 * or chord vocabulary outside quotations in a segment nothing withdraws and no other command of the batch
 * owns whole. MIDI transform phrases ("chord progression") and "chord track" name no chord add. The plan
 * must answer such a request with a chord call.
 */
export function promptRequestsChords(
    prompt: string,
    context: ProjectContext,
    plannedActionNames: readonly string[]
): boolean {
    const list = readChordList(prompt, context, plannedActionNames);
    if (list.kind === 'list') {
        return true;
    }
    if (list.kind === 'refused') {
        return list.reason !== CHORD_WITHDRAWN_REASON;
    }
    if (splitChordClauses(prompt, context).some((clause) => !isNegatedBefore(clause.prefix))) {
        return true;
    }
    const plansAChord = plannedActionNames.includes('addChordEvent');
    const masked = maskMidiTransformPhrases(maskChordPrompt(prompt, context));
    // Masking keeps every character in place, so the masked glyphs can be written back as the prompt's own
    // characters: a track named "Chords" or "G" hides no chord request from the readers, while quotations
    // and MIDI transform phrases stay blanked.
    if (prompt.length !== masked.length) {
        throw new Error(`Chord prompt masking changed the prompt length from ${prompt.length} to ${masked.length}`);
    }
    const unmasked = Array.from(masked, (character, index) =>
        character === PROJECT_REFERENCE_MASK_GLYPH ? (prompt[index] ?? character) : character
    ).join('');
    return splitChordSegmentSpans(masked).some((span) => {
        const segment = span.text;
        if (isWithdrawn(segment) || isOwnedByOtherCommand(segment, plannedActionNames)) {
            return false;
        }
        const text = unmasked.slice(span.start, span.end).replaceAll(NAMING_PHRASE, '');
        return namesChordOutright(text) || hasBareRootPosition(text) || (!plansAChord && opensAChordAdd(text));
    });
}
