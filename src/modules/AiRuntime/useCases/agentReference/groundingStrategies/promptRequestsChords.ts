import { type ProjectContext } from '../../../models/ProjectContext';

import { CHORD_WITHDRAWN_REASON } from './chordResidue';
import { hasBareRootPosition } from './hasBareRootPosition';
import { isNegatedBefore } from './isNegatedBefore';
import { maskChordPrompt } from './maskChordPrompt';
import { maskMidiTransformPhrases } from './maskMidiTransformPhrases';
import { namesChordOutright } from './namesChordOutright';
import { readChordList } from './readChordList';
import { resolvesToPlannedCommand } from './resolvesToPlannedCommand';
import { splitChordClauses } from './splitChordClauses';
import { splitChordSegments } from './splitChordSegments';

/**
 * Whether the prompt asks for at least one chord to be added: a read list, a chord clause nothing negates,
 * or unnegated chord vocabulary outside quotations that no other command of the batch and no MIDI
 * transform phrase ("chord progression") owns. The plan must answer such a request with a chord call.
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
    return splitChordSegments(maskMidiTransformPhrases(maskChordPrompt(prompt, context))).some(
        (segment) =>
            !isNegatedBefore(segment) &&
            !resolvesToPlannedCommand(segment, plannedActionNames) &&
            (namesChordOutright(segment) || hasBareRootPosition(segment))
    );
}
