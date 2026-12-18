/** The tolerance the grounding value rules compare a stated figure to a provider's number by. */
const FIGURE_TOLERANCE = 0.000_001;

/**
 * Whether a call set answers a pure percent list exactly: one call per listed track and no other, each stating
 * its track's own figure as the linear `gain` argument ("75%" is 0.75), and none stating the level in decibels.
 * The set is all-or-nothing, so a list whose figures are swapped, repeated, omitted or restated in another
 * form grounds no member.
 */
export function admitsPurePercentListCalls(
    percents: ReadonlyMap<string, number>,
    calls: readonly Readonly<Record<string, unknown>>[],
    targetArgument: string
): boolean {
    if (calls.length !== percents.size) {
        return false;
    }
    const answered = new Set<unknown>();
    for (const call of calls) {
        const percent = percents.get(String(call[targetArgument]));
        const { gain } = call;
        if (
            percent === undefined ||
            answered.has(call[targetArgument]) ||
            typeof gain !== 'number' ||
            call.gainDb !== undefined ||
            call.deltaDb !== undefined ||
            Math.abs(gain - percent / 100) >= FIGURE_TOLERANCE
        ) {
            return false;
        }
        answered.add(call[targetArgument]);
    }
    return true;
}
