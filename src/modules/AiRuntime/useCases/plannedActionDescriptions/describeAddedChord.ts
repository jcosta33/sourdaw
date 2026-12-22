import { timeSignatureMapStore } from '#/modules/Transport/stores';
import {
    formatMusicalLength,
    formatMusicalPosition,
    getBarNumberAtBeat,
    getMeterAtBeat,
} from '#/modules/Transport/useCases';
import { DEFAULT_CHORD_DURATION_BEATS } from '#/utils/chordVocabulary';
import { type AppAction } from '#/utils/handlerContract';
import { NOTE_NAMES } from '#/utils/noteNames';

import { type ProjectContext } from '../../models/ProjectContext';

/** The chord and where the ruler shows it, or `null` when the root names no pitch. */
export function describeAddedChord(
    action: Extract<AppAction, { type: 'addChordEvent' }>,
    context: ProjectContext
): string | null {
    const { beat, root, quality, duration } = action.payload;
    const rootName = NOTE_NAMES[root];
    if (rootName === undefined) {
        return null;
    }
    const [defaultNumerator, defaultDenominator] = context.timeSignature;
    const meter = { changes: timeSignatureMapStore.value?.changes ?? [], defaultNumerator, defaultDenominator };
    const bar = getBarNumberAtBeat({ ...meter, beat });
    const position = formatMusicalPosition({ ...meter, beat });
    const length = formatMusicalLength({
        ...meter,
        startBeat: beat,
        lengthBeats: duration ?? DEFAULT_CHORD_DURATION_BEATS,
    });
    // The card stores this text and shows it again after the meter may have changed, so it says what it counted in.
    const { numerator, denominator } = getMeterAtBeat({ ...meter, beat });
    return `Add ${rootName} ${quality} chord at bar ${String(bar)} (${position}), length ${length}, planned in ${String(numerator)}/${String(denominator)}`;
}
