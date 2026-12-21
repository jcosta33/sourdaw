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
import { opensAChordAdd } from './opensAChordAdd';
import { opensAChordWordAdd } from './opensAChordWordAdd';
import { type PlacedRoot } from './placeRoot';
import { readBareRootPositions } from './readBareRootPositions';
import { readBarPositionBeat } from './readBarPositionBeat';
import { readChordList } from './readChordList';
import { readFreeBareRootPositions } from './readFreeBareRootPositions';
import { readPlacedChords } from './readPlacedChords';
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
 * placed at a beat or bar, or a root at a position, that no planned note or name answers. The plan must answer
 * such a request with a chord call. A refusal here rejects the whole batch, so chord vocabulary that only names a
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
    // Each planned name and note answers at most one placed root, across the whole prompt.
    const unusedNames = plannedCalls.flatMap(({ arguments: { name } }) => (typeof name === 'string' ? [name] : []));
    const unplacedNotes = readPlannedNotePlacements(plannedCalls, context);
    function isUnanswered(root: PlacedRoot): boolean {
        return !takeName(unusedNames, root.spelling) && !takeNotePlacement(unplacedNotes, root, context);
    }
    return splitChordSegmentSpans(masked).some((span) => {
        const segment = span.text;
        if (isWithdrawn(segment) || isOwnedByOtherCommand(segment, plannedActionNames)) {
            return false;
        }
        const text = dropNames(unmasked.slice(span.start, span.end));
        if (opensAChordWordAdd(text)) {
            return true;
        }
        const addsAChord = !plansAChord && opensAChordAdd(text);
        // A project name stays masked for the chord phrases, so a track called Am places no chord.
        const placed = [...readPlacedChords(dropNames(segment)), ...readBareRoots(text, addsAChord)];
        // A chord add is answered only when it puts a root at a position and the plan answers every one.
        return placed.some(isUnanswered) || (addsAChord && placed.length === 0);
    });
}

/** A chord add is asked for every root it places; other text only for those no lead word or command claims. */
function readBareRoots(text: string, addsAChord: boolean): PlacedRoot[] {
    if (addsAChord) {
        return readBareRootPositions(text);
    }
    return readFreeBareRootPositions(text).filter((root) => !root.hasNameOrKeyLead);
}

/** Takes the first planned name that is exactly the spelling out of `unusedNames`, and says whether there was one. */
function takeName(unusedNames: string[], spelling: string): boolean {
    const index = unusedNames.indexOf(spelling);
    if (index < 0) {
        return false;
    }
    unusedNames.splice(index, 1);
    return true;
}

/** The mask glyph keeps the name's place, so "marker named Verse Am7" leaves Am7 after a name, not a noun. */
function dropNames(text: string): string {
    return text.replaceAll(NAMING_PHRASE, PROJECT_REFERENCE_MASK_GLYPH);
}

/**
 * Takes the first planned note whose pitch class is the root's and that starts at the position's beat out of
 * `unplacedNotes`, and says whether there was one. A position that states no beat takes none.
 */
function takeNotePlacement(unplacedNotes: NotePlacement[], position: PlacedRoot, context: ProjectContext): boolean {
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

function readPositionBeat({ unit, figure }: PlacedRoot, context: ProjectContext): number | null {
    if (figure === null || unit === 'beat') {
        return figure;
    }
    return Number.isInteger(figure) && figure >= 1 ? readBarPositionBeat(figure, context) : null;
}
