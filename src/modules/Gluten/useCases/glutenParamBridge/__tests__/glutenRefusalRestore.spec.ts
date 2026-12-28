import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
    const trackStoreValue: { value: unknown } = { value: null };
    return {
        executeUserAppAction: vi.fn<() => Promise<void>>(),
        updateDeviceParam: vi.fn(),
        trackStoreValue,
    };
});

vi.mock('#/modules/Command/useCases', () => ({
    executeUserAppAction: mocks.executeUserAppAction,
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    updateDeviceParam: mocks.updateDeviceParam,
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    derivedDeviceParameterValue: () => undefined,
    planStoredLinkedParameterWrites: () => ({ writes: [], changesProject: false }),
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    trackStore: {
        get value() {
            return mocks.trackStoreValue.value;
        },
    },
    resolveEligibleDeviceWriteTarget: (deviceId: string) => ({ status: 'eligible', trackId: 't1', deviceId }),
}));

import { getGlutenState, glutenStore } from '../../../stores/glutenStore';
import { setGlutenParamWithAudio } from '../setGlutenParamWithAudio';

function savedDevice(parameterValues: Record<string, number>): void {
    mocks.trackStoreValue.value = {
        tracks: [{ id: 't1', devices: [{ id: 'd1', type: 'gluten', parameterValues }] }],
    };
}

beforeEach(() => {
    mocks.executeUserAppAction.mockReset();
    mocks.executeUserAppAction.mockResolvedValue(undefined);
    mocks.updateDeviceParam.mockReset();
    mocks.trackStoreValue.value = null;
    glutenStore.set({});
});

describe('a Gluten change the project refused', () => {
    it('puts the panel and engine back on the saved threshold', async () => {
        savedDevice({ threshold: -24 });

        setGlutenParamWithAudio('d1', 'threshold', -9);
        expect(getGlutenState('d1').patch.threshold).toBe(-9);

        await vi.waitFor(() => {
            expect(getGlutenState('d1').patch.threshold).toBe(-24);
            expect(mocks.updateDeviceParam).toHaveBeenLastCalledWith('t1', 'd1', 'threshold', -24);
        });
    });
});
