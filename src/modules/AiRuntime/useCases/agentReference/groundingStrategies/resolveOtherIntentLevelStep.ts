import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { crossFaderLevelContinuation } from './crossFaderLevelContinuation';
import { matchesEmbeddedTrackGainClause } from './matchesEmbeddedTrackGainClause';
import { type ActionPromptScope, type PromptClause } from './promptScope';
import { type PromptClauseSpan } from './splitAttachedSourceClauses';

/**
 * Handles a clause whose resolved intent belongs to a different action than `actionName`:
 * appends an embedded `setTrackGain` scope when a `setTrackPan` clause refers back to the
 * track by pronoun, otherwise delegates cross-fader continuation tracking.
 */
export function resolveOtherIntentLevelStep(input: {
    actionName: string;
    catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>;
    clause: PromptClauseSpan;
    context: ProjectContext;
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[];
    intentActionType: string;
    intentPhrase: string;
    matchingScopes: ActionPromptScope[];
    previousClause: PromptClause | undefined;
    previousContinuationLead: PromptClause | undefined;
    trackDeclaresRange: boolean;
}): { takesContinuation: boolean; continuationLead: PromptClause | undefined } {
    if (matchesEmbeddedTrackGainClause(input.actionName, input.intentActionType, input.clause.masked)) {
        input.matchingScopes.push({ ...input.clause, directional: false, matchedIntentPhrase: input.intentPhrase });
        return { takesContinuation: false, continuationLead: undefined };
    }
    return crossFaderLevelContinuation.resolveCrossFaderContinuation({
        actionName: input.actionName,
        catalog: input.catalog,
        clause: input.clause,
        context: input.context,
        continuesScope: false,
        decibelLevelForms: input.decibelLevelForms,
        intentActionType: input.intentActionType,
        previousClause: input.previousClause,
        previousContinuationLead: input.previousContinuationLead,
        previousScope: undefined,
        trackDeclaresRange: input.trackDeclaresRange,
    });
}
