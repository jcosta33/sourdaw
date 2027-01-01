import { formatBarBeatSixteenth } from '../models/MusicalPositionFormat';

import { timeSignatureMapStore } from './timeSignatureMapStore';
import { transportStore } from './transportStore';

type ReadMusicalPositionAtBeatInput = {
    beat: number;
};

/**
 * The timeline position as 1-based `bar.beat.sixteenth` through the project's meter map.
 * A foreign handler reads it for the same reason it reads `readBarAtBeat` and `readBarStartBeat`:
 * reaching Transport's use-case barrel from a handler closes an import cycle.
 */
export function readMusicalPositionAtBeat({ beat }: ReadMusicalPositionAtBeatInput): string {
    return formatBarBeatSixteenth(timeSignatureMapStore.value?.changes ?? [], beat, {
        defaultNumerator: transportStore.value?.timeSignatureNumerator ?? 4,
        defaultDenominator: transportStore.value?.timeSignatureDenominator ?? 4,
    });
}
