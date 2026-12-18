const UNGROUNDED_REASON = 'Provider action is not grounded in the user request';

/**
 * Why a provider call has no scope in the request.
 *
 * - `unansweredLevelTracks` holds the tracks the request states a level for that no call sets. It comes first:
 *   the request states a level no call answers, whatever else limited the scope.
 * - `ranges` holds the clauses that limited the call's level to part of the song and so dropped the scope it
 *   would otherwise have had; the reason quotes the first and says what would work.
 *
 * With neither, the call was ungrounded for a reason no range explains.
 */
export function readUngroundedReason(
    actionName: string,
    evidence: { ranges: readonly string[]; unansweredLevelTracks: readonly string[] }
): string {
    const [track] = evidence.unansweredLevelTracks;
    if (track !== undefined) {
        return `The request states a level for ${track} that no ${actionName} call sets, so no level change is grounded. Set every level the request states.`;
    }
    const [range] = evidence.ranges;
    if (range === undefined) {
        return UNGROUNDED_REASON;
    }
    return `${actionName} changes the level for the whole song; "${range}" limits it to part of the song. Drop that range, or ask for volume automation over that section.`;
}
