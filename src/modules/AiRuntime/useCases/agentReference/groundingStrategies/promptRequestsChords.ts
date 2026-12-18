import { type ProjectContext } from '../../../models/ProjectContext';

import { CHORD_WITHDRAWN_REASON } from './chordResidue';
import { isNegatedBefore } from './isNegatedBefore';
import { readChordList } from './readChordList';
import { splitChordClauses } from './splitChordClauses';

/** Whether the prompt asks for at least one chord to be added: a read list or a chord clause nothing negates. */
export function promptRequestsChords(prompt: string, context: ProjectContext): boolean {
    const list = readChordList(prompt, context);
    if (list.kind === 'list') {
        return true;
    }
    if (list.kind === 'refused') {
        return list.reason !== CHORD_WITHDRAWN_REASON;
    }
    return splitChordClauses(prompt, context).some((clause) => !isNegatedBefore(clause.prefix));
}
