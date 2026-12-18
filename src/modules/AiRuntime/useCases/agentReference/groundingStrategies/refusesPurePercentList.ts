import { type ProjectContext } from '../../../models/ProjectContext';

import { admitsPurePercentListCalls } from './admitsPurePercentListCalls';
import { getNamedReferenceSpans } from './getNamedReferenceSpans';

/**
 * Whether a request read as a pure percent list refuses its calls. The list is all-or-nothing: every call
 * must state its track's own figure (`admitsPurePercentListCalls`), and the scopes the request's clauses
 * formed must hold a slot for exactly the tracks the list names, so a member the reader counts but no scope
 * absorbs ("the Bass track to 50%") is never silently dropped. A request that is no such list refuses nothing here.
 */
export function refusesPurePercentList(input: {
    calls: readonly Readonly<Record<string, unknown>>[];
    context: ProjectContext;
    percents: ReadonlyMap<string, number> | null;
    referenceSlotCount: number;
    scopes: readonly { text: string }[];
    targetRules: readonly { argument: string }[];
}): boolean {
    const { percents } = input;
    if (percents === null) {
        return false;
    }
    const named = new Set(
        input.scopes.flatMap((scope) => getNamedReferenceSpans(scope.text, input.context.tracks).map((span) => span.id))
    );
    const coversList =
        input.referenceSlotCount === percents.size &&
        named.size === percents.size &&
        [...percents.keys()].every((trackId) => named.has(trackId));
    return !coversList || !admitsPurePercentListCalls(percents, input.calls, input.targetRules[0]?.argument ?? '');
}
