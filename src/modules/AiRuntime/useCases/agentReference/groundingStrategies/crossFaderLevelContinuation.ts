import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { continuesLevelChange } from './continuesLevelChange';
import { continuesOntoNonTrackObject } from './continuesOntoNonTrackObject';
import { maskActionPrompt } from './maskActionPrompt';
import { namesLevelOutsideActionFader } from './namesLevelOutsideActionFader';
import { type ActionPromptScope, type PromptClause } from './promptScope';
import { readsAsLevelClause } from './readsAsLevelClause';
import { resolveClauseActionIntent } from './resolveClauseActionIntent';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

function maskAsTrackGainClause(clause: PromptClause, context: ProjectContext): PromptClause {
    return {
        ...clause,
        masked: maskActionPrompt({
            actionName: 'setTrackGain',
            prompt: clause.text,
            context,
            masksProjectReferences: true,
        }),
    };
}

/**
 * Returns the masked track-level lead clause when `clause` opens a valid `setTrackGain` level list,
 * letting `setMasterGain` (whose own prompt is not project-reference masked) inherit its lead unit.
 */
function readTrackLevelLeadClause(input: {
    catalog: GroundingCatalog;
    clause: PromptClause;
    context: ProjectContext;
    trackDeclaresRange: boolean;
}): PromptClause | undefined {
    const trackClause = maskAsTrackGainClause(input.clause, input.context);
    const entry = input.catalog.find((candidate) => candidate.actionType === 'setTrackGain');
    if (
        entry === undefined ||
        resolveClauseActionIntent(trackClause.masked, input.catalog, 'setTrackGain')?.actionType !== 'setTrackGain' ||
        namesLevelOutsideActionFader('setTrackGain', trackClause, input.context) ||
        !readsAsLevelClause({
            clause: trackClause,
            closesOnRange: input.trackDeclaresRange,
            context: input.context,
            entry,
        })
    ) {
        return undefined;
    }
    return trackClause;
}

/**
 * When `clause` opens a level list on the *other* fader (`setTrackGain` <-> `setMasterGain`), returns
 * the lead clause to retain for subsequent continuations (masked for `setTrackGain` when needed).
 */
export function readOtherFaderLevelLead(input: {
    actionName: string;
    catalog: GroundingCatalog;
    clause: PromptClause;
    context: ProjectContext;
    intentActionType: string | undefined;
    trackDeclaresRange: boolean;
}): PromptClause | undefined {
    if (
        input.actionName === 'setTrackGain' &&
        input.intentActionType === 'setMasterGain' &&
        namesLevelOutsideActionFader('setTrackGain', input.clause, input.context)
    ) {
        return input.clause;
    }
    if (
        input.actionName === 'setMasterGain' &&
        (input.intentActionType === undefined || input.intentActionType === 'setTrackGain')
    ) {
        return readTrackLevelLeadClause(input);
    }
    return undefined;
}

function continuesOtherFaderLevel(input: {
    actionName: string;
    clause: PromptClause;
    context: ProjectContext;
    continuationLead: Pick<PromptClause, 'masked'> | undefined;
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[];
    previousScope: ActionPromptScope | undefined;
}): boolean {
    const lead = input.previousScope ?? input.continuationLead;
    if (input.actionName === 'setTrackGain') {
        return (
            namesLevelOutsideActionFader('setTrackGain', input.clause, input.context) &&
            continuesLevelChange(input.clause, input.decibelLevelForms, lead, input.context)
        );
    }
    if (input.actionName === 'setMasterGain') {
        const trackClause = maskAsTrackGainClause(input.clause, input.context);
        return (
            !namesLevelOutsideActionFader('setTrackGain', trackClause, input.context) &&
            !continuesOntoNonTrackObject('track', trackClause, input.context) &&
            continuesLevelChange(trackClause, input.decibelLevelForms, lead, input.context)
        );
    }
    return false;
}

/**
 * Updates level-list continuation state for a clause this action skipped: opens a lead when the
 * clause starts a list on the other fader, or keeps the active lead open across a continuation on
 * the other fader.
 */
export function resolveCrossFaderContinuation(input: {
    actionName: string;
    catalog: GroundingCatalog;
    clause: PromptClause;
    context: ProjectContext;
    continuesScope: boolean;
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[];
    intentActionType: string | undefined;
    previousContinuationLead: PromptClause | undefined;
    previousScope: ActionPromptScope | undefined;
    trackDeclaresRange: boolean;
}): { takesContinuation: boolean; continuationLead: PromptClause | undefined } {
    if (input.decibelLevelForms.length === 0) {
        return { takesContinuation: false, continuationLead: undefined };
    }
    const otherLead = readOtherFaderLevelLead(input);
    if (otherLead) {
        return { takesContinuation: true, continuationLead: otherLead };
    }
    if (
        input.continuesScope &&
        continuesOtherFaderLevel({
            actionName: input.actionName,
            clause: input.clause,
            context: input.context,
            continuationLead: input.previousContinuationLead,
            decibelLevelForms: input.decibelLevelForms,
            previousScope: input.previousScope,
        })
    ) {
        return { takesContinuation: true, continuationLead: input.previousContinuationLead ?? input.previousScope };
    }
    return { takesContinuation: false, continuationLead: undefined };
}
