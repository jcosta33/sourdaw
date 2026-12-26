import { getDrumEngineLabel } from '../../models/getDrumEngineLabel';
import { type DrumEngineType } from '../../models/ToasterKit';

// A pad shows its engine under its own name, which says the instrument. A list of engines has no such name, and a
// kit can have saved an engine the card does not offer, whose name must not read as one it does.
const LIST_ENGINE_NAMES: Partial<Record<DrumEngineType, string>> = {
    'hihat-closed': 'Closed hat',
    'hihat-open': 'Open hat',
    'hihat-fm-closed': 'FM closed hat',
    'hihat-fm-open': 'FM open hat',
    'tom-808-mid': 'Mid tom 808',
    'tom-808-high': 'High tom 808',
    'conga-808-low': 'Low conga 808',
    'conga-808-high': 'High conga 808',
    'kick-analog': 'Analog kick',
    'snare-analog': 'Analog snare',
    'fm-kick': 'FM kick',
    'fm-perc': 'FM perc',
};

/** An engine's name in a list of engines: the pad's word, completed where that word needs the pad. */
export function getStepEngineName(engine: DrumEngineType): string {
    return LIST_ENGINE_NAMES[engine] ?? getDrumEngineLabel(engine);
}
