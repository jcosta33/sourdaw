import { type ProjectContext } from '../../../models/ProjectContext';

import { REQUEST_VERB } from './chordRequestVerbs';
import { CHORD_WITHDRAWN_REASON } from './chordResidue';
import { getCancellationCues } from './getCancellationCues';
import { hasBareRootPosition } from './hasBareRootPosition';
import { isNegatedBefore } from './isNegatedBefore';
import { isOwnedByOtherCommand } from './isOwnedByOtherCommand';
import { maskChordPrompt } from './maskChordPrompt';
import { maskMidiTransformPhrases } from './maskMidiTransformPhrases';
import { namesChordOutright } from './namesChordOutright';
import { opensAChordAdd } from './opensAChordAdd';
import { readChordList } from './readChordList';
import { splitChordClauses } from './splitChordClauses';
import { splitChordSegments } from './splitChordSegments';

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
    return splitChordSegments(maskMidiTransformPhrases(maskChordPrompt(prompt, context))).some(
        (segment) =>
            !isWithdrawn(segment) &&
            !isOwnedByOtherCommand(segment, plannedActionNames) &&
            (namesChordOutright(segment) || hasBareRootPosition(segment) || (!plansAChord && opensAChordAdd(segment)))
    );
}
