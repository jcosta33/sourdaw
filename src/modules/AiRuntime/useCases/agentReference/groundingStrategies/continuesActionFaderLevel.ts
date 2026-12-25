import { type ProjectContext } from '../../../models/ProjectContext';

import { continuesLevelChange } from './continuesLevelChange';
import { continuesOntoNonTrackObject } from './continuesOntoNonTrackObject';
import { continuesPurePercentList } from './continuesPurePercentList';
import { isMasterLevelContinuationClause } from './isMasterLevelContinuationClause';
import { namesLevelOutsideActionFader } from './namesLevelOutsideActionFader';
import { type ActionPromptScope, type PromptClause } from './promptScope';

/**
 * Whether a clause continues the level change before it onto this action's own fader: one more track
 * reference and its figure in decibels or percent, naming no other fader and no object other than a track.
 */
export function continuesActionFaderLevel(input: {
    actionName: string;
    clause: PromptClause;
    context: ProjectContext;
    continuationLead?: Pick<PromptClause, 'masked'>;
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[];
    inPurePercentList: boolean;
    previousScope: ActionPromptScope | undefined;
    targetRules: readonly { capability: string }[];
}): boolean {
    const { actionName, clause, context } = input;
    const lead = input.continuationLead ?? input.previousScope;
    let continuesOwnFader: boolean;
    if (actionName === 'setMasterGain') {
        continuesOwnFader = isMasterLevelContinuationClause(clause, input.decibelLevelForms, lead, context);
    } else {
        continuesOwnFader =
            continuesLevelChange(clause, input.decibelLevelForms, lead, context) ||
            (input.inPurePercentList && continuesPurePercentList(clause, input.previousScope, context));
    }
    return (
        input.previousScope?.coordinatedTargets === undefined &&
        continuesOwnFader &&
        !namesLevelOutsideActionFader(actionName, clause, context) &&
        !continuesOntoNonTrackObject(input.targetRules[0]?.capability, clause, context)
    );
}
