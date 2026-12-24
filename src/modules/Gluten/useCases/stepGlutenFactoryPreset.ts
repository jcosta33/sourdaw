import { getGlutenState } from '../stores/glutenStore';

import { GLUTEN_PRESETS, type GlutenPreset } from './glutenPresets';
import { selectGlutenFactoryPreset } from './selectGlutenFactoryPreset';

export type GlutenPresetStep = 1 | -1;

const stepsInFlight = new Map<string, Promise<void>>();

/** The preset one step along the list from `name`, wrapping; a name that is not listed enters at the near end. */
function neighbouringPreset(name: string, step: GlutenPresetStep): GlutenPreset | undefined {
    const index = GLUTEN_PRESETS.findIndex((preset) => preset.name === name);
    if (index === -1) {
        return GLUTEN_PRESETS.at(step === 1 ? 0 : -1);
    }
    return GLUTEN_PRESETS[(index + step + GLUTEN_PRESETS.length) % GLUTEN_PRESETS.length];
}

export function stepGlutenFactoryPreset(deviceId: string, step: GlutenPresetStep): Promise<void> {
    async function load(): Promise<void> {
        const preset = neighbouringPreset(getGlutenState(deviceId).patch.name, step);
        if (preset) {
            await selectGlutenFactoryPreset(deviceId, preset.id);
        }
    }

    // A step starts from the preset the one before it loaded. Starting both from the same preset would move once
    // and have the second load refused as stale.
    const previous = stepsInFlight.get(deviceId) ?? Promise.resolve();
    const next = previous.then(load, load);
    stepsInFlight.set(deviceId, next);
    return next;
}
