import { isStrictCourtesyClause } from '../isStrictCourtesyClause';

import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { type ActionPromptScope, type PromptClause } from './promptScope';

/**
 * Whether the scope states a percent figure: any Unicode number character (`\p{N}`, so superscripts and
 * fullwidth digits count), then a percent sign (`%`, `％`, `٪`) or the word "percent" or "per cent". The
 * reading paths take fewer forms, so this only widens what is refused.
 */
function statesPercent(scope: ActionPromptScope): boolean {
    return /\p{N}\s*(?:[%％٪]|per\s*cent)/iu.test(scope.masked);
}

/** Whether the clause states a figure: any Unicode number character in its masked text. */
function statesFigure(maskedClause: string): boolean {
    return /\p{N}/u.test(maskedClause);
}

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
        statesFigure(clause.masked) &&
        (namesTrack(clause, tracks) || !clause.masked.includes(PROJECT_REFERENCE_MASK_GLYPH))
    );
}

/**
 * Whether the clause is a track named whole and nothing else but separators and the joining words "the", "a",
 * "an", "to", "at", "on" and "and" ("Drums", "Drums to,"): a separator cut its figure off, so the figure
 * follows in a clause of its own. A track beside any other word ("don't touch Keys", "Vocals too") is a
 * protection or another statement, not a level cut in two.
 */
function isBareTrackClause(clause: PromptClause, tracks: readonly { id: string; name: string }[]): boolean {
    const spans = getNamedReferenceSpans(clause.text, tracks).toSorted((left, right) => right.start - left.start);
    if (spans.length === 0) {
        return false;
    }
    const withoutTracks = spans.reduce(
        (text, span) => `${text.slice(0, span.start)} ${text.slice(span.end)}`,
        clause.text
    );
    return withoutTracks.replaceAll(/\b(?:the|a|an|to|at|on|and)\b/giu, '').replaceAll(/[\s\p{P}]/gu, '') === '';
}

/**
 * Whether the clause names a track whole and states a figure, in any unit. A device or other object it
 * names ("Reverb to 30%") is no track, so its figure states no track's level.
 */
function namesTrackBesideFigure(clause: PromptClause, tracks: readonly { id: string; name: string }[]): boolean {
    return statesFigure(clause.masked) && namesTrack(clause, tracks);
}

/**
 * Whether the unread clause withdraws a percent head that took in no continuation. A clause that opens
 * another action does so only by naming a track beside a figure; a clause that resolves no action does so
 * by stating a figure no other object owns or by being a bare track name, since a separator may have split
 * the two ("Drums, 60%").
 */
function withdrawsLoneHead(input: {
    clause: PromptClause;
    opensOtherAction: boolean;
    tracks: readonly { id: string; name: string }[];
}): boolean {
    if (input.opensOtherAction) {
        return namesTrackBesideFigure(input.clause, input.tracks);
    }
    return statesOwnerlessOrTrackFigure(input.clause, input.tracks) || isBareTrackClause(input.clause, input.tracks);
}

/**
 * Withdraws the last scope when an unread clause after its percent list may state a level of its own: the
 * list is ambiguous, so a read list refuses before it and grounds no call. The caller reaches here only
 * for a clause that opens no action of this kind and continues nothing, so no reader owns it ("and Bass
 * please", "50% on the guitars", "everything else to 50%").
 *
 * - A percent head that took in no continuation grounds alone. A clause that resolves no action withdraws it
 *   when it states a figure no other object owns (beside a track or no reference, not "Reverb to 30%") or is
 *   a bare track name, since it may state another track's level however a separator splits the two ("Drums,
 *   60%", "60%, on Drums"); a clause that opens another action withdraws it
 *   only when it names a track whole beside a figure. Courtesy and filler with neither ("thanks a lot", "if
 *   possible"), and an action naming no track with a figure ("and mute Drums", "set tempo to 120", "solo
 *   Bass"), leave the head.
 *
 * The rules below hold for a scope that took in a continuation, a list.
 * - A clause directly after the list (`continuesScope`) withdraws it unless it is strict courtesy
 *   ("please", "thanks"), which states no level.
 * - A clause after an intervening action clause ("mute Keys, 50% on the guitars") no longer continues the
 *   list, so only a clause that states a figure withdraws it; "mute Bass, looks good" leaves the list as it
 *   was.
 * - A clause that opens another action (`opensOtherAction`: "set Bass to 50%", read as a device parameter)
 *   withdraws it only when it names a track beside a figure in any unit, since that may state the track's level
 *   and no call of the list answers it; a mute, a tempo change or a pan with no named track leaves the list.
 */
export function popScopeBeforeUnreadClause(
    scopes: ActionPromptScope[],
    input: {
        clause: PromptClause;
        continuesScope: boolean;
        opensOtherAction: boolean;
        tracks: readonly { id: string; name: string }[];
        /** VCA groups carry a fader of their own, so a figure beside one may state its level. */
        vcaGroups: readonly { id: string; name: string }[] | undefined;
    }
): void {
    const last = scopes.at(-1);
    if (last === undefined || !statesPercent(last)) {
        return;
    }
    const vcaGroups = input.vcaGroups ?? [];
    const faders = [...input.tracks, ...vcaGroups];
    if (last.continuationStarts === undefined) {
        if (withdrawsLoneHead({ ...input, tracks: faders })) {
            scopes.pop();
        }
        return;
    }
    if (input.opensOtherAction) {
        if (namesTrackBesideFigure(input.clause, faders)) {
            scopes.pop();
        }
        return;
    }
    if (input.continuesScope) {
        if (!isStrictCourtesyClause(input.clause.masked)) {
            scopes.pop();
        }
        return;
    }
    if (statesFigure(input.clause.masked)) {
        scopes.pop();
    }
}
