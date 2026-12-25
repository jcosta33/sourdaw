import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';
import { words } from '../../perceptualConstraints/words';
import { LEVEL_CONTROL_WORDS } from '../protectionObjectForms';
import { retainsCourtesyLevelContinuation } from '../retainsCourtesyLevelContinuation';

import { continuesLevelChange } from './continuesLevelChange';
import { continuesOntoNonTrackObject } from './continuesOntoNonTrackObject';
import { findPromptNumbers } from './findPromptNumbers';
import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { isGenericDeviceIntent } from './isGenericDeviceIntent';
import { isLevelContinuationClause } from './isLevelContinuationClause';
import { isMasterLevelContinuationClause } from './isMasterLevelContinuationClause';
import { maskActionPrompt } from './maskActionPrompt';
import { maskNonMasterReferences } from './maskNonMasterReferences';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { namesLevelOutsideActionFader } from './namesLevelOutsideActionFader';
import { type ActionPromptScope, type PromptClause } from './promptScope';
import { readsAsLevelClause } from './readsAsLevelClause';
import { resolveClauseActionIntent } from './resolveClauseActionIntent';
import { statesLevelQualifier } from './statesLevelQualifier';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

type ContinuationState = {
    takesContinuation: boolean;
    continuationLead: PromptClause | undefined;
};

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
 * Whether `clause` is an unqualified master level clause (no section range, restriction or
 * retraction), and not a send clause. Only a plain master lead may open a track continuation.
 */
function isPlainMasterLevelLead(clause: PromptClause, catalog: GroundingCatalog, context: ProjectContext): boolean {
    const entry = catalog.find((candidate) => candidate.actionType === 'setMasterGain');
    if (entry === undefined) {
        return false;
    }
    const otherMasked = maskNonMasterReferences(clause.text, context);
    return (
        /\bmaster\b/iu.test(otherMasked) &&
        !statesLevelQualifier({ clause: { text: clause.text, masked: otherMasked }, context, entry })
    );
}

const ENDS_ON_MASKED_REFERENCE = new RegExp(
    String.raw`${PROJECT_REFERENCE_MASK_GLYPH}+(?:\s+${words(LEVEL_CONTROL_WORDS)})?\s*$`,
    'iu'
);
const STARTS_ON_MASKED_REFERENCE = new RegExp(
    String.raw`^\s*(?:(?:the|a|an)\s+)?${PROJECT_REFERENCE_MASK_GLYPH}+`,
    'u'
);

/**
 * Whether `clause` is the tail of a split coordinated list ("set Vocals" | "Drums volume to 75%"):
 * the splitter cuts on "and", leaving a bare track reference fragment with no intent or figure
 * immediately before a verb-less referenced-phrase clause.
 */
function isSplitCoordinatedTrackLead(input: {
    catalog: GroundingCatalog;
    clause: PromptClause;
    context: ProjectContext;
    previousClause: PromptClause | undefined;
    trackClause: PromptClause;
}): boolean {
    if (input.previousClause === undefined || !STARTS_ON_MASKED_REFERENCE.test(input.trackClause.masked)) {
        return false;
    }
    const previousTrackMasked = maskAsTrackGainClause(input.previousClause, input.context).masked;
    const previousIntent = resolveClauseActionIntent(previousTrackMasked, input.catalog, 'setTrackGain');
    const isFragmentIntent =
        previousIntent === null ||
        isGenericDeviceIntent(previousIntent.phrase) ||
        previousIntent.actionType === 'setTrackGain';
    return (
        ENDS_ON_MASKED_REFERENCE.test(previousTrackMasked) &&
        findPromptNumbers(previousTrackMasked).length === 0 &&
        isFragmentIntent
    );
}

/**
 * Returns the masked track-level lead clause when `clause` opens a valid single-target
 * `setTrackGain` level list, letting `setMasterGain` (whose own prompt is not project-reference
 * masked) inherit its lead unit without opening off coordinated multi-track lists.
 */
function readTrackLevelLeadClause(input: {
    catalog: GroundingCatalog;
    clause: PromptClause;
    context: ProjectContext;
    previousClause: PromptClause | undefined;
    trackDeclaresRange: boolean;
}): PromptClause | undefined {
    const trackClause = maskAsTrackGainClause(input.clause, input.context);
    const entry = input.catalog.find((candidate) => candidate.actionType === 'setTrackGain');
    if (
        entry === undefined ||
        getNamedReferenceSpans(input.clause.text, input.context.tracks).length !== 1 ||
        isSplitCoordinatedTrackLead({
            catalog: input.catalog,
            clause: input.clause,
            context: input.context,
            previousClause: input.previousClause,
            trackClause,
        }) ||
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
function readOtherFaderLevelLead(input: {
    actionName: string;
    catalog: GroundingCatalog;
    clause: PromptClause;
    context: ProjectContext;
    intentActionType: string | undefined;
    previousClause: PromptClause | undefined;
    trackDeclaresRange: boolean;
}): PromptClause | undefined {
    if (
        input.actionName === 'setTrackGain' &&
        input.intentActionType === 'setMasterGain' &&
        isPlainMasterLevelLead(input.clause, input.catalog, input.context)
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

function readSkippedOtherFaderContinuation(input: {
    actionName: string;
    clause: PromptClause;
    context: ProjectContext;
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[];
    previousContinuationLead: Pick<PromptClause, 'masked'> | undefined;
    previousScope: ActionPromptScope | undefined;
}): { matched: boolean; decibelClause?: PromptClause } {
    const lead = input.previousContinuationLead ?? input.previousScope;
    if (input.actionName === 'setTrackGain') {
        if (
            namesLevelOutsideActionFader('setTrackGain', input.clause, input.context) &&
            isMasterLevelContinuationClause(input.clause, input.decibelLevelForms, lead, input.context)
        ) {
            return {
                matched: true,
                decibelClause: isMasterLevelContinuationClause(
                    input.clause,
                    input.decibelLevelForms,
                    undefined,
                    input.context
                )
                    ? input.clause
                    : undefined,
            };
        }
        return { matched: false };
    }
    if (input.actionName === 'setMasterGain') {
        const trackClause = maskAsTrackGainClause(input.clause, input.context);
        if (
            !namesLevelOutsideActionFader('setTrackGain', trackClause, input.context) &&
            !continuesOntoNonTrackObject('track', trackClause, input.context) &&
            continuesLevelChange(trackClause, input.decibelLevelForms, lead, input.context)
        ) {
            return {
                matched: true,
                decibelClause: isLevelContinuationClause(trackClause.masked, input.decibelLevelForms)
                    ? trackClause
                    : undefined,
            };
        }
    }
    return { matched: false };
}

/**
 * Computes the continuation state when `namesLevelOutsideActionFader` matches on the current
 * action's own intent: only a plain master lead opens a track continuation.
 */
function openOutsideFaderContinuation(input: {
    actionName: string;
    catalog: GroundingCatalog;
    clause: PromptClause;
    context: ProjectContext;
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[];
}): ContinuationState {
    const takesContinuation =
        input.decibelLevelForms.length > 0 &&
        (input.actionName !== 'setTrackGain' || isPlainMasterLevelLead(input.clause, input.catalog, input.context));
    return {
        takesContinuation,
        continuationLead: takesContinuation ? input.clause : undefined,
    };
}

/**
 * Applies a matched continuation clause to `matchingScopes`: merges into a contiguous same-fader
 * scope, or starts a fresh scope when the list began on or crossed the other fader. Advances
 * `continuationLead` when a decibel continuation switches away from a percent lead.
 */
function applyMatchedLevelContinuation<TScope extends ActionPromptScope>(input: {
    actionName: string;
    clause: PromptClause;
    context: ProjectContext;
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[];
    matchingScopes: TScope[];
    merge: (previousScope: TScope) => TScope;
    newScope: TScope;
    previousContinuationLead: PromptClause | undefined;
    previousScope: TScope | undefined;
}): ContinuationState {
    if (input.previousScope && !input.previousContinuationLead) {
        input.matchingScopes[input.matchingScopes.length - 1] = input.merge(input.previousScope);
        return { takesContinuation: true, continuationLead: undefined };
    }
    input.matchingScopes.push(input.newScope);
    let switchedToDecibel: boolean;
    if (input.actionName === 'setMasterGain') {
        switchedToDecibel = isMasterLevelContinuationClause(
            input.clause,
            input.decibelLevelForms,
            undefined,
            input.context
        );
    } else {
        switchedToDecibel = isLevelContinuationClause(input.clause.masked, input.decibelLevelForms);
    }
    return {
        takesContinuation: true,
        continuationLead: switchedToDecibel ? input.clause : input.previousContinuationLead,
    };
}

/**
 * Updates level-list continuation state for a clause this action skipped: opens a lead when the
 * clause starts a list on the other fader, keeps the active lead open across a continuation on the
 * other fader (advancing to that clause if it switched units to decibels), or retains it across
 * standalone strict courtesy.
 */
function resolveCrossFaderContinuation(input: {
    actionName: string;
    catalog: GroundingCatalog;
    clause: PromptClause;
    context: ProjectContext;
    continuesScope: boolean;
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[];
    intentActionType: string | undefined;
    previousClause: PromptClause | undefined;
    previousContinuationLead: PromptClause | undefined;
    previousScope: ActionPromptScope | undefined;
    retainCourtesy?: boolean;
    trackDeclaresRange: boolean;
}): ContinuationState {
    if (input.decibelLevelForms.length === 0) {
        return { takesContinuation: false, continuationLead: undefined };
    }
    const otherLead = readOtherFaderLevelLead(input);
    if (otherLead) {
        return { takesContinuation: true, continuationLead: otherLead };
    }
    if (input.continuesScope) {
        const skipped = readSkippedOtherFaderContinuation(input);
        if (skipped.matched) {
            return {
                takesContinuation: true,
                continuationLead: skipped.decibelClause ?? input.previousContinuationLead ?? input.previousScope,
            };
        }
    }
    if (
        input.retainCourtesy &&
        retainsCourtesyLevelContinuation(input.continuesScope, input.clause.masked, input.decibelLevelForms)
    ) {
        return { takesContinuation: true, continuationLead: input.previousContinuationLead };
    }
    return { takesContinuation: false, continuationLead: undefined };
}

/** Continuation state helpers for level lists that span `setTrackGain` and `setMasterGain`. */
export const crossFaderLevelContinuation = {
    openOutsideFaderContinuation,
    applyMatchedLevelContinuation,
    resolveCrossFaderContinuation,
};
