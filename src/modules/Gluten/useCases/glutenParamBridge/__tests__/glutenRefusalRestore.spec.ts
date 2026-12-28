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
    clampDeviceParameterValue: ({ value }: { value: number }) => value,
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

async function flushFrame(): Promise<void> {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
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

    it('keeps a newer preview of the same parameter when an earlier commit is refused', async () => {
        savedDevice({ threshold: -24 });
        const commit = Promise.withResolvers<void>();
        mocks.executeUserAppAction.mockReturnValueOnce(commit.promise);

        setGlutenParamWithAudio('d1', 'threshold', -9);
        expect(getGlutenState('d1').patch.threshold).toBe(-9);

        setGlutenParamWithAudio('d1', 'threshold', -30, true);
        await flushFrame();
        expect(mocks.updateDeviceParam).toHaveBeenLastCalledWith('t1', 'd1', 'threshold', -30);

        commit.resolve();
        await commit.promise;

        expect(getGlutenState('d1').patch.threshold).toBe(-30);
        expect(mocks.updateDeviceParam).toHaveBeenLastCalledWith('t1', 'd1', 'threshold', -30);
    });

    it('plays the saved value when a newer release rests there while an earlier commit is refused', async () => {
        savedDevice({ threshold: -24 });
        const earlier = Promise.withResolvers<void>();
        const later = Promise.withResolvers<void>();
        mocks.executeUserAppAction.mockReturnValueOnce(earlier.promise).mockReturnValueOnce(later.promise);

        setGlutenParamWithAudio('d1', 'threshold', -9);
        setGlutenParamWithAudio('d1', 'threshold', -24);
        expect(getGlutenState('d1').patch.threshold).toBe(-24);

        earlier.resolve();
        await earlier.promise;
        later.resolve();
        await later.promise;

        await vi.waitFor(() => {
            expect(mocks.updateDeviceParam).toHaveBeenLastCalledWith('t1', 'd1', 'threshold', -24);
        });
    });

    it('restores the hydrated effective value of a malformed saved parameter', async () => {
        savedDevice({ oversampling: 3 });

        setGlutenParamWithAudio('d1', 'oversampling', 4);

        await vi.waitFor(() => {
            expect(getGlutenState('d1').patch.oversampling).toBe(2);
            expect(mocks.updateDeviceParam).toHaveBeenLastCalledWith('t1', 'd1', 'oversampling', 2);
        });
    });
});
