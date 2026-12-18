import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { resolveClauseActionIntent } from './resolveClauseActionIntent';

const LEADING_CONNECTIVE = /^(?:(?:and then|then|and|also|now|next|ok|okay)\s+)+/iu;

/**
 * Whether the segment is the words of a command other than a chord add, and the batch holds a call of
 * that very command. A segment resolving to a command the batch does not hold is owned by nothing.
 */
export function resolvesToPlannedCommand(segment: string, plannedActionNames: readonly string[]): boolean {
    const intent = resolveClauseActionIntent(
        segment.replace(LEADING_CONNECTIVE, ''),
        getExecutableAppActionGroundingCatalog()
    );
    return intent !== null && intent.actionType !== 'addChordEvent' && plannedActionNames.includes(intent.actionType);
}
