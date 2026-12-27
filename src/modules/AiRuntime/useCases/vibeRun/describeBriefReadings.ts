import { type BriefReading } from '../../models/BriefReading';

import { describeOpposingVibeQuality } from './describeOpposingVibeQuality';
import { describeUnmatchedMixQualities } from './describeUnmatchedMixQualities';
import { readOpposingVibeQualities } from './readOpposingVibeQualities';

/** The card lines for a request that reads more than one way, naming each pull its readings keep apart. */
export function describeBriefReadings(
    readings: readonly BriefReading[],
    unmatchedQualities?: readonly string[]
): string[] {
    const opposing = readOpposingVibeQualities(readings.flatMap((reading) => reading.plan.batches));
    const unmatchedNotice = unmatchedQualities === undefined ? null : describeUnmatchedMixQualities(unmatchedQualities);
    const lines = [
        'This request reads more than one way, so no batches are planned yet:',
        ...readings.map((reading) => `- ${reading.name}: ${reading.descriptors.join(', ')}`),
        ...opposing.map((quality) => `${describeOpposingVibeQuality(quality)}, so no one reading holds both.`),
    ];
    if (unmatchedNotice !== null) {
        lines.push(unmatchedNotice);
    }
    lines.push(
        'Confirm records the brief only. Choosing a reading runs the plan shown for it; a track measured silent after the choice is left out.'
    );
    return lines;
}
