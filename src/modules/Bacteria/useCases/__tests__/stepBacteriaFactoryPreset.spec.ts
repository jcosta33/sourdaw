import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_PATCH } from '../../models/BacteriaPatch';
import { bacteriaStore, DEFAULT_BACTERIA_STATE, getBacteriaState } from '../../stores/bacteriaStore';
import { selectBacteriaFactoryPreset } from '../bacteriaParamBridge/selectBacteriaFactoryPreset';
import { BACTERIA_PRESET_GROUPS, BACTERIA_PRESETS } from '../bacteriaPresets';
import { stepBacteriaFactoryPreset } from '../stepBacteriaFactoryPreset';

vi.mock('../bacteriaParamBridge/selectBacteriaFactoryPreset', () => ({ selectBacteriaFactoryPreset: vi.fn() }));

const select = vi.mocked(selectBacteriaFactoryPreset);
const DEVICE_ID = 'bacteria-step-device';
const LISTED = BACTERIA_PRESET_GROUPS.flatMap((group) => group.presets);
const IDS = LISTED.map((preset) => preset.id);
const NAMES = LISTED.map((preset) => preset.name);

function putOn(name: string | undefined): void {
    bacteriaStore.set({
        [DEVICE_ID]: { ...DEFAULT_BACTERIA_STATE, patch: { ...DEFAULT_PATCH, name: name ?? '' } },
    });
}

/** Loads as the real selection does: the device carries the new name once the load resolves. */
function loadPreset(_deviceId: string, presetId: string): Promise<void> {
    return Promise.resolve().then(() => putOn(BACTERIA_PRESETS.find((preset) => preset.id === presetId)?.name));
}

describe('stepBacteriaFactoryPreset', () => {
    beforeEach(() => {
        select.mockReset();
        select.mockImplementation(loadPreset);
    });

    it.each<[string, string | undefined, 1 | -1, string | undefined]>([
        ['the preset after it, going forward', NAMES[1], 1, IDS[2]],
        ['the preset before it, going back', NAMES[1], -1, IDS[0]],
        ['the first preset, forward from the last', NAMES.at(-1), 1, IDS[0]],
        ['the last preset, back from the first', NAMES[0], -1, IDS.at(-1)],
        ['the first preset, forward from a name not in the list', 'My own', 1, IDS[0]],
        ['the last preset, back from a name not in the list', 'My own', -1, IDS.at(-1)],
    ])('loads %s', async (_case, name, step, expected) => {
        putOn(name);

        await stepBacteriaFactoryPreset(DEVICE_ID, step);

        expect(select.mock.calls).toEqual([[DEVICE_ID, expected]]);
    });

    it('moves two presets when stepped twice before the first load resolves', async () => {
        putOn(NAMES[0]);

        await Promise.all([stepBacteriaFactoryPreset(DEVICE_ID, 1), stepBacteriaFactoryPreset(DEVICE_ID, 1)]);

        expect(select.mock.calls).toEqual([
            [DEVICE_ID, IDS[1]],
            [DEVICE_ID, IDS[2]],
        ]);
        expect(getBacteriaState(DEVICE_ID).patch.name).toBe(NAMES[2]);
    });

    it('still takes the next step after a load rejects', async () => {
        putOn(NAMES[0]);
        select.mockImplementationOnce(() => Promise.reject(new Error('load failed')));

        const failed = stepBacteriaFactoryPreset(DEVICE_ID, 1);
        const following = stepBacteriaFactoryPreset(DEVICE_ID, 1);

        await expect(failed).rejects.toThrow('load failed');
        await following;
        expect(select.mock.calls).toEqual([
            [DEVICE_ID, IDS[1]],
            [DEVICE_ID, IDS[1]],
        ]);
    });
});
