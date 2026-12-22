import { timeSignatureMapStore } from '#/modules/Transport/stores';
import { formatMusicalLength, formatMusicalPosition, getBarNumberAtBeat } from '#/modules/Transport/useCases';
import { DEFAULT_CHORD_DURATION_BEATS } from '#/utils/chordVocabulary';
import { type AppAction } from '#/utils/handlerContract';
import { NOTE_NAMES } from '#/utils/noteNames';

import { type ProjectContext } from '../../models/ProjectContext';
import { METER_COMMAND_NAMES } from '../agentReference/groundingStrategies/commandScopeOverrideStrategy';

/** The chord and where the ruler shows it, or `null` when the root names no pitch. */
export function describeAddedChord(
    action: Extract<AppAction, { type: 'addChordEvent' }>,
    context: ProjectContext,
    actions: readonly AppAction[]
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
    const description = `Add ${rootName} ${quality} chord at bar ${String(bar)} (${position}), length ${length}`;
    // The bar is worked out before the plan's meter change runs, and a chord stated in beats may sit beside one.
    const changesMeter = actions.some((planned) => METER_COMMAND_NAMES.includes(planned.type));
    return changesMeter ? `${description}, counted in the current meter` : description;
}
