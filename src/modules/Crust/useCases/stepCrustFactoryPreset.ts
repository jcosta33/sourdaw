import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { neighbourByName } from '#/utils/neighbourByName';

import { getCrustState } from '../stores/crustStore';

import { CRUST_PRESET_GROUPS } from './crustPresets';
import { selectCrustFactoryPreset } from './selectCrustFactoryPreset';

type CrustPresetStep = 1 | -1;

const stepsInFlight = new Map<string, Promise<void>>();

const LISTED_PRESETS = CRUST_PRESET_GROUPS.flatMap((group) => group.presets);

/** Loads the factory preset before or after the current one, each step one history entry. */
export function stepCrustFactoryPreset(deviceId: string, step: CrustPresetStep): Promise<void> {
    const pressedIn = captureProjectIdentity();

    async function load(): Promise<void> {
        // A step still waiting when another project replaces this one was never meant for it.
        if (captureProjectIdentity() !== pressedIn) {
            return;
        }

        const preset = neighbourByName(LISTED_PRESETS, getCrustState(deviceId).patch.name, step);
        if (preset) {
            await selectCrustFactoryPreset(deviceId, preset.id);
        }
    }

    // A step starts from the preset the one before it loaded, so fast clicks on one device run in turn.
    const previous = stepsInFlight.get(deviceId) ?? Promise.resolve();
    const next = previous.then(load, load);
    stepsInFlight.set(deviceId, next);
    return next;
}
