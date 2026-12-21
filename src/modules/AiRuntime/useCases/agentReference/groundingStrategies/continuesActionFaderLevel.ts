import { type ProjectContext } from '../../../models/ProjectContext';

import { continuesLevelChange } from './continuesLevelChange';
import { continuesOntoNonTrackObject } from './continuesOntoNonTrackObject';
import { continuesPurePercentList } from './continuesPurePercentList';
import { namesLevelOutsideActionFader } from './namesLevelOutsideActionFader';
import { type ActionPromptScope, type PromptClause } from './promptScope';

/**
 * Whether a clause continues the level change before it onto this action's own fader: one more track
 * reference and its figure in decibels or percent, naming no other fader and no object other than a track.
 * `targetCapability` is the capability of the action's first target.
 */
export function continuesActionFaderLevel(input: {
    actionName: string;
    clause: PromptClause;
    context: ProjectContext;
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[];
    inPurePercentList: boolean;
    previousScope: ActionPromptScope | undefined;
    targetCapability: string | undefined;
}): boolean {
    const { actionName, clause, context } = input;
    return (
        input.previousScope?.coordinatedTargets === undefined &&
        (continuesLevelChange(clause, input.decibelLevelForms, input.previousScope, context) ||
            (input.inPurePercentList && continuesPurePercentList(clause, input.previousScope, context))) &&
        !namesLevelOutsideActionFader(actionName, clause, context) &&
        !continuesOntoNonTrackObject(input.targetCapability, clause, context)
    );
}
