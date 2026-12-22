import { FADER_MAX_GAIN } from '#/utils/audioLevelLaw';

/** The tolerance the grounding value rules compare a stated figure to a provider's number by. */
const FIGURE_TOLERANCE = 0.000_001;

/** Whether a call carries exactly its target and its linear gain, as the track gain validator requires. */
function hasOnlyTargetAndGain(call: Readonly<Record<string, unknown>>, targetArgument: string): boolean {
    const keys = Object.keys(call);
    return keys.length === 2 && keys.includes(targetArgument) && keys.includes('gain');
}

/**
 * Whether a call set answers a pure percent list exactly: one call per listed track and no other, each carrying
 * only its target and its track's own figure as the linear `gain` argument ("75%" is 0.75), none stating the level
 * in decibels, and every figure within the fader's range, the one the track gain validator admits. The set is
 * all-or-nothing, so a list whose figures are swapped, repeated, omitted, out of range or restated in another
 * form grounds no member, whatever the later validation would have made of each call alone.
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
            !hasOnlyTargetAndGain(call, targetArgument) ||
            typeof gain !== 'number' ||
            percent < 0 ||
            percent / 100 > FADER_MAX_GAIN ||
            Math.abs(gain - percent / 100) >= FIGURE_TOLERANCE
        ) {
            return false;
        }
        answered.add(call[targetArgument]);
    }
    return true;
}
