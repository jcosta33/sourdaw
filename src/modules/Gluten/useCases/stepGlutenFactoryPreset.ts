import { neighbourByName } from '#/utils/neighbourByName';

import { getGlutenState } from '../stores/glutenStore';

import { GLUTEN_PRESET_GROUPS } from './glutenPresets';
import { selectGlutenFactoryPreset } from './selectGlutenFactoryPreset';

export type GlutenPresetStep = 1 | -1;

const stepsInFlight = new Map<string, Promise<void>>();

const LISTED_PRESETS = GLUTEN_PRESET_GROUPS.flatMap((group) => group.presets);

export function stepGlutenFactoryPreset(deviceId: string, step: GlutenPresetStep): Promise<void> {
    async function load(): Promise<void> {
        const preset = neighbourByName(LISTED_PRESETS, getGlutenState(deviceId).patch.name, step);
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
