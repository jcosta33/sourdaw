import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
    type StoredDevice = {
        id: string;
        type?: string;
        parameterValues: Record<string, unknown>;
    };
    type StoredTrack = {
        id: string;
        devices: StoredDevice[];
    };

    const trackStoreValue: { value: { tracks: StoredTrack[] } | null } = { value: null };
    const engineValues = new Map<string, number>();

    const updateDeviceParam = vi.fn((_trackId: string, _deviceId: string, paramId: string, value: number) => {
        engineValues.set(paramId, value);
    });

    return {
        executeUserAppAction: vi.fn<(_action: unknown) => Promise<void>>(),
        updateDeviceParam,
        trackStoreValue,
        engineValues,
    };
});

vi.mock('#/modules/Command/useCases', () => ({
    executeUserAppAction: mocks.executeUserAppAction,
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    updateDeviceParam: mocks.updateDeviceParam,
}));

// These cases exercise Gluten scalar parameters, which set no linked values.
// Linked previews are covered by the real Arrangement integration specs.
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

import { DEFAULT_PATCH } from '../../../models/GlutenPatch';
import { getGlutenState, glutenStore } from '../../../stores/glutenStore';
import { setGlutenParamWithAudio } from '../setGlutenParamWithAudio';

function savedDevice(parameterValues: Record<string, unknown>): void {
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
    mocks.updateDeviceParam.mockClear();
    mocks.engineValues.clear();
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

    it('repairs the engine when the newer release at saved truth is refused first', async () => {
        savedDevice({ threshold: -24 });
        const earlier = Promise.withResolvers<void>();
        const later = Promise.withResolvers<void>();
        mocks.executeUserAppAction.mockReturnValueOnce(earlier.promise).mockReturnValueOnce(later.promise);

        setGlutenParamWithAudio('d1', 'threshold', -9);
        setGlutenParamWithAudio('d1', 'threshold', -24);

        later.resolve();
        await later.promise;

        expect(getGlutenState('d1').patch.threshold).toBe(-24);
        expect(mocks.updateDeviceParam).toHaveBeenLastCalledWith('t1', 'd1', 'threshold', -24);

        earlier.resolve();
        await earlier.promise;
    });

    it('restores the hydrated effective value of a malformed saved parameter', async () => {
        savedDevice({ oversampling: 3 });

        setGlutenParamWithAudio('d1', 'oversampling', 4);

        await vi.waitFor(() => {
            expect(getGlutenState('d1').patch.oversampling).toBe(2);
            expect(mocks.updateDeviceParam).toHaveBeenLastCalledWith('t1', 'd1', 'oversampling', 2);
        });
    });

    it('truncates a fractional saved oversampling value as hydration does', async () => {
        savedDevice({ oversampling: 1.9 });

        setGlutenParamWithAudio('d1', 'oversampling', 4);

        await vi.waitFor(() => {
            expect(getGlutenState('d1').patch.oversampling).toBe(1);
            expect(mocks.engineValues.get('oversampling')).toBe(1);
        });
    });

    it('restores the default when the saved threshold is not finite', async () => {
        savedDevice({ threshold: Number.NaN });

        setGlutenParamWithAudio('d1', 'threshold', -9);

        await vi.waitFor(() => {
            expect(getGlutenState('d1').patch.threshold).toBe(DEFAULT_PATCH.threshold);
            expect(mocks.engineValues.get('threshold')).toBe(DEFAULT_PATCH.threshold);
        });
    });

    it('does not restore a saved threshold that is not a number', async () => {
        savedDevice({ amount: 80, threshold: 'unreadable' });

        setGlutenParamWithAudio('d1', 'threshold', -9);

        await vi.waitFor(() => {
            expect(getGlutenState('d1').patch.threshold).toBe(DEFAULT_PATCH.threshold);
            expect(mocks.engineValues.get('threshold')).toBe(DEFAULT_PATCH.threshold);
        });
    });

    it('restores the default for a non-finite saved boolean', async () => {
        savedDevice({ autoRelease: Number.NaN });

        setGlutenParamWithAudio('d1', 'autoRelease', false);

        await vi.waitFor(() => {
            expect(getGlutenState('d1').patch.autoRelease).toBe(DEFAULT_PATCH.autoRelease);
            expect(mocks.engineValues.get('autoRelease')).toBe(1);
        });
    });

    it('restores the default topology for an out-of-range saved index', async () => {
        savedDevice({ topology: 99 });

        setGlutenParamWithAudio('d1', 'topology', 'opto');

        await vi.waitFor(() => {
            expect(getGlutenState('d1').patch.topology).toBe(DEFAULT_PATCH.topology);
            expect(mocks.engineValues.get('topology')).toBe(0);
        });
    });

    it('keeps a newer preview when an older commit succeeds and writes the engine', async () => {
        savedDevice({ threshold: -24 });
        const commit = Promise.withResolvers<void>();
        mocks.executeUserAppAction.mockImplementationOnce(() => {
            void commit.promise.then(() => {
                savedDevice({ threshold: -9 });
                mocks.updateDeviceParam('t1', 'd1', 'threshold', -9);
                return undefined;
            });
            return commit.promise;
        });

        setGlutenParamWithAudio('d1', 'threshold', -9);
        setGlutenParamWithAudio('d1', 'threshold', -30, true);
        await flushFrame();
        expect(mocks.engineValues.get('threshold')).toBe(-30);

        commit.resolve();
        await commit.promise;

        await vi.waitFor(() => {
            expect(getGlutenState('d1').patch.threshold).toBe(-30);
            expect(mocks.engineValues.get('threshold')).toBe(-30);
        });
    });
});
