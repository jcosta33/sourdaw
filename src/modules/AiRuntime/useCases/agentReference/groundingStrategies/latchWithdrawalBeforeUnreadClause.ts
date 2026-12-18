import { getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';
import { isStrictCourtesyClause } from '../isStrictCourtesyClause';

import { classifyPromptDecibelFigures } from './classifyPromptDecibelFigures';
import { findPromptNumbers } from './findPromptNumbers';
import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { type ActionPromptScope, type PromptClause } from './promptScope';

/**
 * Whether a clause stated a level no call answers; once set it stays set for the whole request. It also
 * remembers the pan clause the walk last read: the count of this action's scopes when it was read, so a
 * later clause that opens another of this action's scopes no longer continues that pan. `unreadPercentLevel`
 * records an unread clause that stated a track's percent level, which withdraws the calls only once a
 * percent scope opens ("put Keys at 30%; set the volume to 45% on Bass and 60% on Drums").
 */
export type WithdrawalLatch = { withdrawn: boolean; panScopeCount?: number; unreadPercentLevel?: boolean };

/** Whether the text states a figure: any Unicode number character. */
function statesFigure(maskedText: string): boolean {
    return /\p{N}/u.test(maskedText);
}

/** Whether the text states a decibel figure, read by the shared decibel figure classifier. */
function statesDecibel(maskedText: string): boolean {
    return classifyPromptDecibelFigures(maskedText, findPromptNumbers(maskedText)).length > 0;
}

/**
 * Whether the text states a figure that is a level: a percent in any spelling or a decibel figure. A bar
 * number, a count or a tempo beside a track states no level, so it withdraws nothing.
 */
function statesLevelFigure(maskedText: string): boolean {
    return PERCENT_FIGURE.test(maskedText) || statesDecibel(maskedText);
}

/**
 * Whether the scope's head states a figure and is no decibel head, however it spells its unit. The head is
 * the text before the first continuation, so a track-first percent list that took in a decibel continuation
 * is still a percent list. A decibel head or list is read as before.
 */
function statesNonDecibelFigure(scope: ActionPromptScope): boolean {
    const head = scope.masked.slice(0, scope.continuationStarts?.[0]);
    return statesFigure(head) && !statesDecibel(head);
}

/** The action name of a pan, whose percent is a stereo position and no level. */
const PAN_ACTION_NAME = 'setTrackPan';

/** The fader-level action whose scopes this module reads; any other action's scope is no level. */
export const LEVEL_ACTION_NAME = 'setTrackGain';

/**
 * A figure with a percent unit, in any spelling the prompt writes it: a percent sign (`%`, `％`, `٪`), or
 * "percent", "per cent", "per-cent", "pct" or "pc" after a number character.
 */
export const PERCENT_FIGURE = /\p{N}\s*(?:[%％٪]|per[\s-]?cent|pct|pc)(?!\p{L})/iu;

/**
 * Whether the clause states a figure with a level unit (a percent form or decibels) and names no project
 * reference, so no object owns the level: "set it to 60%", "set it to -3 dB" after "mute Drums".
 */
function statesOwnerlessLevel(maskedClause: string): boolean {
    return (
        !maskedClause.includes(PROJECT_REFERENCE_MASK_GLYPH) &&
        (PERCENT_FIGURE.test(maskedClause) || statesDecibel(maskedClause))
    );
}

/**
 * Whether a clause that opens another action withdraws a read scope: it names a track beside a figure, or
 * carries a level unit through a pronoun with no reference at all. "set tempo to 120" and "mute Drums" do
 * neither.
 */
function withdrawsOnOtherAction(input: {
    actionName: string;
    clause: PromptClause;
    tracks: readonly { id: string; name: string }[];
}): boolean {
    // A pan states a percent that is a position in the stereo field, never a level, and its own call owns it.
    // A clause only labelled a pan ("right now Bass to 60%") states no position and is read as any other.
    if (input.actionName === PAN_ACTION_NAME) {
        return !PAN_POSITION.test(input.clause.masked) && namesTrackBesideFigure(input, input.tracks);
    }
    return namesTrackBesideFigure(input, input.tracks) || statesOwnerlessLevel(input.clause.masked);
}

/**
 * A percent that is a stereo position: a percent figure with a side after it ("20% right", "20% to the left")
 * or before it ("left by 20%"). It continues a pan clause ("pan Guitar Left 20% left and Guitar Right 20%
 * right") and is the pan call's, never a track's level.
 */
const PAN_POSITION =
    /\p{N}\s*(?:[%％٪]|per[\s-]?cent)\s*(?:to\s+the\s+)?(?:left|right)\b|\b(?:left|right)\s*(?:by\s+)?\p{N}[\p{N}.,]*\s*(?:[%％٪]|per[\s-]?cent)/iu;

/** Whether the clause names a track whole. A device or other object it names ("Reverb") is no track. */
function namesTrack(clause: PromptClause, tracks: readonly { id: string; name: string }[]): boolean {
    return getNamedReferenceSpans(clause.text, tracks).length > 0;
}

/**
 * Whether the clause states a figure that no other project object owns: a figure beside a track, or beside
 * no project reference at all ("60%", "60% on Drum"). A figure beside only a device or another non-track
 * object ("Reverb to 30%") states no track's level.
 */
function statesOwnerlessOrTrackFigure(clause: PromptClause, tracks: readonly { id: string; name: string }[]): boolean {
    return (
        statesLevelFigure(clause.masked) &&
        (namesTrack(clause, tracks) || !clause.masked.includes(PROJECT_REFERENCE_MASK_GLYPH))
    );
}

/**
 * Whether the clause names a track whole and states a figure, in any unit. A device or other object it
 * names ("Reverb to 30%") is no track, so its figure states no track's level.
 */
function namesTrackBesideFigure(
    input: { actionName: string; clause: PromptClause },
    tracks: readonly { id: string; name: string }[]
): boolean {
    return statesOtherActionFigure(input.actionName, input.clause.masked) && namesTrack(input.clause, tracks);
}

/**
 * Whether a clause that opens another action states a figure that may be a level: a percent or decibel
 * figure, or any figure when the action takes a number of its own ("set Bass to 0.5"). The figure of an
 * action that takes none ("mute Drums at bar 5") is a position or a length, never a level.
 */
function statesOtherActionFigure(actionName: string, maskedText: string): boolean {
    const takesNumber = getExecutableAppActionGroundingRules(actionName)?.valueRules.some(
        (rule) => rule.kind === 'number-if-present'
    );
    return statesLevelFigure(maskedText) || (takesNumber === true && statesFigure(maskedText));
}

/**
 * Whether the unread clause withdraws a percent head that took in no continuation. A clause that opens
 * another action does so only by naming a track beside a figure; a clause that resolves no action does so
 * by stating a figure no other object owns; a separator that splits a track from its figure ("Drums, 60%")
 * leaves that figure in a clause of its own.
 */
function withdrawsLoneHead(input: {
    clause: PromptClause;
    /** Whether the clause right before this one was a pan clause, or continued one. */
    continuesPan: boolean;
    otherActionName: string | undefined;
    tracks: readonly { id: string; name: string }[];
}): boolean {
    if (input.otherActionName !== undefined) {
        return withdrawsOnOtherAction({ ...input, actionName: input.otherActionName });
    }
    const isPanPosition = input.continuesPan && PAN_POSITION.test(input.clause.masked);
    return !isPanPosition && statesOwnerlessOrTrackFigure(input.clause, input.tracks);
}

/**
 * Latches a withdrawal of the action's calls when an unread clause after its percent list may state a level of its own: the
 * list is ambiguous, so a read list refuses before it and grounds no call. The caller reaches here only
 * for a clause that opens no action of this kind and continues nothing, so no reader owns it ("and Bass
 * please", "50% on the guitars", "everything else to 50%").
 *
 * - A percent head that took in no continuation grounds alone. A clause that resolves no action withdraws it
 *   when it states a figure no other object owns (beside a track or no reference, not "Reverb to 30%"),
 *   since it may state another track's level however a separator splits the two ("Drums, 60%", "60%, on
 *   Drums"); a clause that opens another action withdraws it only when it names a track whole beside a
 *   figure. Courtesy and filler with neither ("thanks a lot", "if
 *   possible"), and an action naming no track with a figure ("and mute Drums", "set tempo to 120", "solo
 *   Bass"), leave the head.
 *
 * The rules below hold for a scope that took in a continuation, a list.
 * - A clause directly after the list (`continuesScope`) withdraws it unless it is strict courtesy
 *   ("please", "thanks"), which states no level.
 * - A clause after an intervening action clause ("mute Keys, 50% on the guitars") no longer continues the
 *   list, so only a clause that states a figure withdraws it; "mute Bass, looks good" leaves the list as it
 *   was.
 * - A clause that opens another action (`otherActionName`: "set Bass to 50%", read as a device parameter)
 *   withdraws it only when it names a track beside a figure in any unit, or carries a percent or decibel
 *   figure with no project reference and is no pan ("mute Drums and set it to 60%"), since that may state a
 *   track's level and no call of the list answers it; a mute, a tempo change or a pan with no named track
 *   leaves the list.
 *
 * Only a `setTrackGain` scope is read, when its head states a figure and is no decibel head, in whatever
 * unit spelling; the scope of any other action (a mute's track position, a rename's name, a tempo) is left.
 *
 * The rule applies when any scope of the action is such a read scope, wherever it stands among them, so a
 * decibel scope after a percent head does not hide the head. The lone-head rules apply when none of the
 * read scopes took in a continuation, the list rules as soon as one did (the stricter set, since a list
 * is ambiguous). When the rule withdraws it sets the request's latch and leaves the scopes as they are.
 * The latch holds for the rest of the request: the caller refuses every call of the action once it is set,
 * whatever scopes the later clauses open, so a later scope never grounds beside a level that no call
 * answers, and a stated level is never dropped beside another that is only partly grounded.
 */
export function latchWithdrawalBeforeUnreadClause(
    scopes: readonly ActionPromptScope[],
    input: {
        /** The action the scopes ground; only a fader level (`setTrackGain`) is read here. */
        actionName: string;
        clause: PromptClause;
        continuesScope: boolean;
        /** The project: its tracks and its VCA groups, which carry a fader of their own, own a figure beside them. */
        context: Pick<ProjectContext, 'tracks' | 'vcaGroups'>;
        /** Set when the clause withdraws; the request's one latch, shared by every reader of its clauses. */
        latch: WithdrawalLatch;
        /** The action another clause opens ("set Bass to 50%" reads as a device parameter), when it opens one. */
        otherActionName: string | undefined;
    }
): void {
    // A clause with no action of its own continues a pan only while the clause before it was one.
    const continuesPan = input.otherActionName === undefined && input.latch.panScopeCount === scopes.length;
    if (input.otherActionName !== undefined) {
        input.latch.panScopeCount = input.otherActionName === PAN_ACTION_NAME ? scopes.length : undefined;
    }
    const vcaGroups = input.context.vcaGroups ?? [];
    const tracks = [...input.context.tracks, ...vcaGroups];
    latchUnreadPercentLevel({ ...input, continuesPan, tracks });
    const readScopes = scopes.filter(statesNonDecibelFigure);
    if (input.actionName !== LEVEL_ACTION_NAME || readScopes.length === 0) {
        return;
    }
    const tookContinuation = readScopes.some((scope) => scope.continuationStarts !== undefined);
    if (tookContinuation && withdrawsList({ ...input, tracks })) {
        input.latch.withdrawn = true;
        return;
    }
    if (!tookContinuation && withdrawsLoneHead({ ...input, continuesPan, tracks })) {
        input.latch.withdrawn = true;
    }
}

/**
 * Whether an unread clause states a percent level of a track. A figure no reference owns ("lower the send to
 * 30%") may be another fader's, so it is no track's level, and a stereo position is never a level.
 */
function statesUnreadPercentLevel(input: {
    clause: PromptClause;
    continuesPan: boolean;
    otherActionName: string | undefined;
    tracks: readonly { id: string; name: string }[];
}): boolean {
    return (
        PERCENT_FIGURE.test(input.clause.masked) && namesTrack(input.clause, input.tracks) && withdrawsLoneHead(input)
    );
}

/**
 * Remembers an unread percent level of a track, whatever scopes were read before it: it may be a fader's, so
 * it counts once a percent fader scope opens (see `isWithdrawalLatched`).
 */
function latchUnreadPercentLevel(input: {
    actionName: string;
    clause: PromptClause;
    continuesPan: boolean;
    latch: WithdrawalLatch;
    otherActionName: string | undefined;
    tracks: readonly { id: string; name: string }[];
}): void {
    if (input.actionName === LEVEL_ACTION_NAME && statesUnreadPercentLevel(input)) {
        input.latch.unreadPercentLevel = true;
    }
}

/** Whether the unread clause withdraws a percent list that took in a continuation. */
function withdrawsList(input: {
    clause: PromptClause;
    continuesScope: boolean;
    otherActionName: string | undefined;
    tracks: readonly { id: string; name: string }[];
}): boolean {
    if (input.otherActionName !== undefined) {
        return withdrawsOnOtherAction({ ...input, actionName: input.otherActionName });
    }
    if (input.continuesScope) {
        return !isStrictCourtesyClause(input.clause.masked);
    }
    return statesLevelFigure(input.clause.masked);
}
