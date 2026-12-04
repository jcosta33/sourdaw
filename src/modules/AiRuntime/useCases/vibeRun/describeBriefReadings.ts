import { type BriefReading } from '../../models/BriefReading';

import { describeOpposingVibeQuality } from './describeOpposingVibeQuality';
import { readOpposingVibeQualities } from './readOpposingVibeQualities';

/** The card lines for a request that reads more than one way, naming each pull its readings keep apart. */
export function describeBriefReadings(readings: readonly BriefReading[]): string[] {
    const opposing = readOpposingVibeQualities(readings.flatMap((reading) => reading.plan.batches));
    return [
        'This request reads more than one way, so no batches are planned yet:',
        ...readings.map((reading) => `- ${reading.name}: ${reading.descriptors.join(', ')}`),
        ...opposing.map((quality) => `${describeOpposingVibeQuality(quality)}, so no one reading holds both.`),
        'Confirm records the brief only. Choosing a reading runs the plan shown for it; a track measured silent after the choice is left out.',
    ];
}
