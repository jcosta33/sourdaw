import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_CRUST_PATCH } from '../../models/CrustPatch';
import { crustStore } from '../../stores/crustStore';
import { CRUST_PRESETS } from '../crustPresets';
import { stepCrustFactoryPreset } from '../stepCrustFactoryPreset';

const selection = vi.hoisted(() => ({
    selectCrustFactoryPreset: vi.fn<(deviceId: string, presetId: string) => Promise<void>>(),
}));

vi.mock('../selectCrustFactoryPreset', () => ({ selectCrustFactoryPreset: selection.selectCrustFactoryPreset }));

function showName(deviceId: string, name: string): void {
    crustStore.set({ ...crustStore.value, [deviceId]: { patch: { ...DEFAULT_CRUST_PATCH, name } } });
}

function load(deviceId: string, presetId: string): Promise<void> {
    const preset = CRUST_PRESETS.find((entry) => entry.id === presetId);
    showName(deviceId, preset?.name ?? presetId);
    return Promise.resolve();
}

describe('stepCrustFactoryPreset', () => {
    beforeEach(() => {
        crustStore.set({});
        selection.selectCrustFactoryPreset.mockReset();
        selection.selectCrustFactoryPreset.mockImplementation(load);
    });

    it.each([
        ['Transparent Master', 1, 'allround-streaming'],
        ['Transparent Master', -1, 'warm-analog'],
        ['Warm Analog', 1, 'transparent-master'],
        ['Init', 1, 'transparent-master'],
        ['Init', -1, 'warm-analog'],
        ['My master', 1, 'transparent-master'],
    ] as const)('steps from %s by %i to %s', async (name, step, presetId) => {
        showName('stepped', name);

        await stepCrustFactoryPreset('stepped', step);

        expect(selection.selectCrustFactoryPreset).toHaveBeenCalledExactlyOnceWith('stepped', presetId);
    });

    it('starts each step from the preset the step before it loaded, one device at a time', async () => {
        showName('busy', 'Transparent Master');
        showName('idle', 'Transparent Master');
        const held = Promise.withResolvers<void>();
        selection.selectCrustFactoryPreset.mockImplementationOnce(async (deviceId, presetId) => {
            await held.promise;
            await load(deviceId, presetId);
        });

        const first = stepCrustFactoryPreset('busy', 1);
        const second = stepCrustFactoryPreset('busy', 1);
        await stepCrustFactoryPreset('idle', -1);

        expect(selection.selectCrustFactoryPreset.mock.calls).toEqual([
            ['busy', 'allround-streaming'],
            ['idle', 'warm-analog'],
        ]);

        held.resolve();
        await Promise.all([first, second]);

        expect(selection.selectCrustFactoryPreset).toHaveBeenLastCalledWith('busy', 'loud-club');
        expect(selection.selectCrustFactoryPreset).toHaveBeenCalledTimes(3);
    });
});
