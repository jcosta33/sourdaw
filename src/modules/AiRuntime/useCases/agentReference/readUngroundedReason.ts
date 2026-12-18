const UNGROUNDED_REASON = 'Provider action is not grounded in the user request';

/** Starts an entry of `ranges` that names a track the request states a level for and no call sets. */
export const UNANSWERED_LEVEL_MARKER = 'unanswered level: ';

/**
 * Why a provider call has no scope in the request. `ranges` holds the clauses that limited the call's
 * level to part of the song and so dropped the scope it would otherwise have had; the reason quotes the
 * first and says what would work. An entry marked as an unanswered level names the track the request states
 * a level for that no call sets. With none, the call was ungrounded for a reason no range explains.
 */
export function readUngroundedReason(actionName: string, ranges: readonly string[]): string {
    const [range] = ranges;
    if (range === undefined) {
        return UNGROUNDED_REASON;
    }
    if (range.startsWith(UNANSWERED_LEVEL_MARKER)) {
        const track = range.slice(UNANSWERED_LEVEL_MARKER.length);
        return `The request states a level for ${track} that no ${actionName} call sets, so no level change is grounded. Set every level the request states.`;
    }
    return `${actionName} changes the level for the whole song; "${range}" limits it to part of the song. Drop that range, or ask for volume automation over that section.`;
}
