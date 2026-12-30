import { neighbourByName } from '#/utils/neighbourByName';

import { getBacteriaState } from '../stores/bacteriaStore';

import { selectBacteriaFactoryPreset } from './bacteriaParamBridge/selectBacteriaFactoryPreset';
import { BACTERIA_PRESET_GROUPS } from './bacteriaPresets';

const stepsInFlight = new Map<string, Promise<void>>();

const LISTED_PRESETS = BACTERIA_PRESET_GROUPS.flatMap((group) => group.presets);

export function stepBacteriaFactoryPreset(deviceId: string, step: 1 | -1): Promise<void> {
    async function load(): Promise<void> {
        const preset = neighbourByName(LISTED_PRESETS, getBacteriaState(deviceId).patch.name, step);
        if (preset) {
            await selectBacteriaFactoryPreset(deviceId, preset.id);
        }
    }

    // A step starts from the preset the one before it loaded. Starting both from the same preset would move once
    // and have the second load refused as stale.
    const previous = stepsInFlight.get(deviceId) ?? Promise.resolve();
    const next = previous.then(load, load);
    stepsInFlight.set(deviceId, next);
    return next;
}
