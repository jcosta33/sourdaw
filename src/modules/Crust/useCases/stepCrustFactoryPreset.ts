import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';

import { getCrustState } from '../stores/crustStore';

import { CRUST_PRESET_GROUPS, type CrustPreset } from './crustPresets';
import { selectCrustFactoryPreset } from './selectCrustFactoryPreset';

type CrustPresetStep = 1 | -1;

const stepsInFlight = new Map<string, Promise<void>>();

const LISTED_PRESETS = CRUST_PRESET_GROUPS.flatMap((group) => group.presets);

/** The listed neighbour, going round at both ends. An unlisted name enters at the end nearest the step. */
function neighbouringPreset(name: string, step: CrustPresetStep): CrustPreset | undefined {
    const index = LISTED_PRESETS.findIndex((preset) => preset.name === name);
    if (index === -1) {
        return LISTED_PRESETS.at(step === 1 ? 0 : -1);
    }

    return LISTED_PRESETS[(index + step + LISTED_PRESETS.length) % LISTED_PRESETS.length];
}

/** Loads the factory preset before or after the current one, each step one history entry. */
export function stepCrustFactoryPreset(deviceId: string, step: CrustPresetStep): Promise<void> {
    const pressedIn = captureProjectIdentity();

    async function load(): Promise<void> {
        // A step still waiting when another project replaces this one was never meant for it.
        if (captureProjectIdentity() !== pressedIn) {
            return;
        }

        const preset = neighbouringPreset(getCrustState(deviceId).patch.name, step);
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
