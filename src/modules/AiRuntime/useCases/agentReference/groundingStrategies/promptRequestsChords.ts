import { type ProjectContext } from '../../../models/ProjectContext';
import { type ToolCallResult } from '../../../models/ToolCallResult';

import { assertSameLength } from './assertSameLength';
import { REQUEST_VERB } from './chordRequestVerbs';
import { CHORD_WITHDRAWN_REASON } from './chordResidue';
import { getCancellationCues } from './getCancellationCues';
import { isNegatedBefore } from './isNegatedBefore';
import { isOwnedByOtherCommand } from './isOwnedByOtherCommand';
import { maskChordPrompt } from './maskChordPrompt';
import { maskMidiTransformPhrases } from './maskMidiTransformPhrases';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { namesAPlacedChord } from './namesAPlacedChord';
import { opensAChordAdd } from './opensAChordAdd';
import { opensAChordWordAdd } from './opensAChordWordAdd';
import { type BareRootPosition, readBareRootPositions } from './readBareRootPositions';
import { readBarPositionBeat } from './readBarPositionBeat';
import { readChordList } from './readChordList';
import { readFreeBareRootPositions } from './readFreeBareRootPositions';
import { type NotePlacement, readPlannedNotePlacements } from './readPlannedNotePlacements';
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
 * Whether the prompt asks for at least one chord to be added: a read list, a chord clause nothing negates, or,
 * in a segment nothing withdraws and no other command of the batch owns whole, a chord add it opens, a chord
 * placed at a beat or bar, or a root at a position that no planned note places. The plan must answer such a
 * request with a chord call. A refusal here rejects the whole batch, so chord vocabulary that only names a
 * thing is read as no request, and a chord worded any other way is an accepted miss.
 */
export function promptRequestsChords(
    prompt: string,
    context: ProjectContext,
    plannedCalls: readonly Pick<ToolCallResult, 'name' | 'arguments'>[]
): boolean {
    const plannedActionNames = plannedCalls.map((call) => call.name);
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
    assertSameLength(prompt, masked);
    const unmasked = Array.from(masked, (character, index) =>
        character === PROJECT_REFERENCE_MASK_GLYPH ? (prompt[index] ?? character) : character
    ).join('');
    // Each planned note accounts for at most one root at a position, across the whole prompt.
    const unplacedNotes = readPlannedNotePlacements(plannedCalls, context);
    function isUnplaced(position: BareRootPosition): boolean {
        return !takeNotePlacement(unplacedNotes, position, context);
    }
    return splitChordSegmentSpans(masked).some((span) => {
        const segment = span.text;
        if (isWithdrawn(segment) || isOwnedByOtherCommand(segment, plannedActionNames)) {
            return false;
        }
        const text = dropNames(unmasked.slice(span.start, span.end));
        // A project name stays masked here, so a track called Am places no chord.
        if (opensAChordWordAdd(text) || namesAPlacedChord(dropNames(segment))) {
            return true;
        }
        if (!plansAChord && opensAChordAdd(text)) {
            // Planned notes answer a chord add only when they place every root it puts at a position.
            const positions = readBareRootPositions(text);
            return positions.filter(isUnplaced).length > 0 || positions.length === 0;
        }
        return readFreeBareRootPositions(text).filter(isUnplaced).length > 0;
    });
}

/** The mask glyph keeps the name's place, so "marker named Verse Am7" leaves Am7 after a name, not a noun. */
function dropNames(text: string): string {
    return text.replaceAll(NAMING_PHRASE, PROJECT_REFERENCE_MASK_GLYPH);
}

/**
 * Takes the first planned note whose pitch class is the root's and that starts at the position's beat out of
 * `unplacedNotes`, and says whether there was one. A position that states no beat takes none.
 */
function takeNotePlacement(
    unplacedNotes: NotePlacement[],
    position: BareRootPosition,
    context: ProjectContext
): boolean {
    const beat = readPositionBeat(position, context);
    const index = unplacedNotes.findIndex(
        (note) => note.pitchClass === position.pitchClass && beat !== null && note.startBeats.includes(beat)
    );
    if (index < 0) {
        return false;
    }
    unplacedNotes.splice(index, 1);
    return true;
}

function readPositionBeat({ unit, figure }: BareRootPosition, context: ProjectContext): number | null {
    if (figure === null || unit === 'beat') {
        return figure;
    }
    return Number.isInteger(figure) && figure >= 1 ? readBarPositionBeat(figure, context) : null;
}
