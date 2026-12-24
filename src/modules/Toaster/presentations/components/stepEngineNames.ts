import { getDrumEngineLabel } from '../../models/getDrumEngineLabel';
import { type DrumEngineType } from '../../models/ToasterKit';

// A pad shows its engine under its own name, which says the instrument. A list of engines has no such name.
const LIST_ENGINE_NAMES: Partial<Record<DrumEngineType, string>> = {
    'hihat-closed': 'Closed hat',
    'hihat-open': 'Open hat',
    'fm-kick': 'FM kick',
    'fm-perc': 'FM perc',
};

/** An engine's name in a list of engines: the pad's word, completed where that word needs the pad. */
export function getStepEngineName(engine: DrumEngineType): string {
    return LIST_ENGINE_NAMES[engine] ?? getDrumEngineLabel(engine);
}
