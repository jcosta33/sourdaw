import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_PATCH } from '../../models/GlutenPatch';
import { glutenStore } from '../../stores/glutenStore';
import { GLUTEN_PRESETS } from '../glutenPresets';
import { selectGlutenFactoryPreset } from '../selectGlutenFactoryPreset';
import { type GlutenPresetStep, stepGlutenFactoryPreset } from '../stepGlutenFactoryPreset';

vi.mock('../selectGlutenFactoryPreset', () => ({ selectGlutenFactoryPreset: vi.fn() }));

const select = vi.mocked(selectGlutenFactoryPreset);
const DEVICE_ID = 'gluten-step-device';
const IDS = GLUTEN_PRESETS.map((preset) => preset.id);
const NAMES = GLUTEN_PRESETS.map((preset) => preset.name);

function putOn(name: string | undefined): void {
    glutenStore.set({ [DEVICE_ID]: { patch: { ...DEFAULT_PATCH, name: name ?? '' }, uiLevel: 1 } });
}

/** Loads as the real selection does: the device carries the new name once the load resolves. */
function loadPreset(_deviceId: string, presetId: string): Promise<void> {
    return Promise.resolve().then(() => {
        putOn(GLUTEN_PRESETS.find((preset) => preset.id === presetId)?.name);
    });
}

describe('stepGlutenFactoryPreset', () => {
    beforeEach(() => {
        select.mockReset();
        select.mockImplementation(loadPreset);
    });

    it.each<[string, string | undefined, GlutenPresetStep, string | undefined]>([
        ['the preset after it, going forward', NAMES[1], 1, IDS[2]],
        ['the preset before it, going back', NAMES[1], -1, IDS[0]],
        ['the first preset, forward from the last', NAMES.at(-1), 1, IDS[0]],
        ['the last preset, back from the first', NAMES[0], -1, IDS.at(-1)],
        ['the first preset, forward from a name not in the list', 'My own', 1, IDS[0]],
        ['the last preset, back from a name not in the list', 'My own', -1, IDS.at(-1)],
    ])('loads %s', async (_case, name, step, expected) => {
        putOn(name);

        await stepGlutenFactoryPreset(DEVICE_ID, step);

        expect(select.mock.calls).toEqual([[DEVICE_ID, expected]]);
    });

    it('moves two presets when stepped twice before the first load resolves', async () => {
        putOn(NAMES[0]);

        await Promise.all([stepGlutenFactoryPreset(DEVICE_ID, 1), stepGlutenFactoryPreset(DEVICE_ID, 1)]);

        expect(select.mock.calls).toEqual([
            [DEVICE_ID, IDS[1]],
            [DEVICE_ID, IDS[2]],
        ]);
    });

    it('still takes the next step after a load rejects', async () => {
        putOn(NAMES[0]);
        select.mockImplementationOnce(() => Promise.reject(new Error('load failed')));

        const failed = stepGlutenFactoryPreset(DEVICE_ID, 1);
        const following = stepGlutenFactoryPreset(DEVICE_ID, 1);

        await expect(failed).rejects.toThrow('load failed');
        await following;
        expect(select.mock.calls).toEqual([
            [DEVICE_ID, IDS[1]],
            [DEVICE_ID, IDS[1]],
        ]);
    });
});
