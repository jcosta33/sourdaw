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
    const navigationRevision = { value: 0 };

    function storedDevice(deviceId: string): StoredDevice | undefined {
        const state = trackStoreValue.value;
        if (state === null) {
            return undefined;
        }
        for (const track of state.tracks) {
            const device = track.devices.find((candidate) => candidate.id === deviceId);
            if (device !== undefined) {
                return device;
            }
        }
        return undefined;
    }

    function derivedGlutenValues(paramId: string, value: number): Readonly<Record<string, number>> | undefined {
        if (paramId === 'amount') {
            const amount = Math.min(100, Math.max(0, value)) / 100;
            return { threshold: -5 - 35 * amount, ratio: 2 + 6 * amount };
        }
        if (paramId === 'vcaType') {
            const type = Math.min(2, Math.max(0, Math.trunc(value)));
            if (type === 0) {
                return { vcaCharacter: 0 };
            }
            if (type === 1) {
                return { vcaCharacter: 0.003 };
            }
            return { vcaCharacter: 0.008 };
        }
        return undefined;
    }

    function derivedGlutenParameterValue(
        _deviceType: string,
        paramId: string,
        savedValues: Record<string, number>
    ): number | undefined {
        const source = paramId === 'vcaCharacter' ? 'vcaType' : 'amount';
        const value = savedValues[source];
        return value === undefined ? undefined : derivedGlutenValues(source, value)?.[paramId];
    }

    const updateDeviceParam = vi.fn((_trackId: string, _deviceId: string, paramId: string, value: number) => {
        engineValues.set(paramId, value);
        const derived = derivedGlutenValues(paramId, value);
        if (derived === undefined) {
            return;
        }
        for (const [derivedParamId, derivedValue] of Object.entries(derived)) {
            engineValues.set(derivedParamId, derivedValue);
        }
    });

    function planStoredLinkedParameterWrites(deviceId: string, paramId: string, value: number) {
        const derived = derivedGlutenValues(paramId, value);
        if (derived === undefined) {
            return { writes: [], changesProject: false };
        }
        const device = storedDevice(deviceId);
        if (Object.is(device?.parameterValues[paramId], value)) {
            return {
                writes: Object.entries(derived).map(([linkedId, derivedValue]) => {
                    const saved = device?.parameterValues[linkedId];
                    if (typeof saved === 'number') {
                        return { paramId: linkedId, saved, engine: saved };
                    }
                    return { paramId: linkedId, saved: null, engine: derivedValue };
                }),
                changesProject: false,
            };
        }
        return {
            writes: Object.entries(derived).map(([linkedId, engine]) => ({
                paramId: linkedId,
                saved: engine,
                engine,
            })),
            changesProject: true,
        };
    }

    return {
        executeUserAppAction: vi.fn<(_action: unknown, _options?: { onCommitted?: () => void }) => Promise<void>>(),
        updateDeviceParam,
        trackStoreValue,
        engineValues,
        navigationRevision,
        derivedGlutenParameterValue,
        planStoredLinkedParameterWrites,
    };
});

vi.mock('#/modules/Command/useCases', () => ({
    executeUserAppAction: mocks.executeUserAppAction,
}));

vi.mock('#/modules/Command/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/stores')>()),
    undoNavigationRevisionStore: {
        get value() {
            return mocks.navigationRevision.value;
        },
        subscribe: () => () => undefined,
        subscribeReact: () => () => undefined,
        getSnapshot: () => mocks.navigationRevision.value,
    },
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    updateDeviceParam: mocks.updateDeviceParam,
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    clampDeviceParameterValue: ({ value }: { value: number }) => value,
    derivedDeviceParameterValue: mocks.derivedGlutenParameterValue,
    planStoredLinkedParameterWrites: mocks.planStoredLinkedParameterWrites,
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
    mocks.navigationRevision.value = 0;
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
        mocks.executeUserAppAction.mockImplementationOnce((_action, options) => {
            void commit.promise.then(() => {
                savedDevice({ threshold: -9 });
                mocks.updateDeviceParam('t1', 'd1', 'threshold', -9);
                options?.onCommitted?.();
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

    it.each(['undo', 'redo'] as const)(
        'does not reapply a newer preview after %s moves saved truth during a pending commit',
        async () => {
            savedDevice({ threshold: -24 });
            const commit = Promise.withResolvers<void>();
            mocks.executeUserAppAction.mockReturnValueOnce(commit.promise);

            setGlutenParamWithAudio('d1', 'threshold', -9);
            setGlutenParamWithAudio('d1', 'threshold', -30, true);
            await flushFrame();
            expect(mocks.engineValues.get('threshold')).toBe(-30);

            mocks.navigationRevision.value += 1;
            savedDevice({ threshold: -12 });
            mocks.updateDeviceParam('t1', 'd1', 'threshold', -12);

            commit.resolve();
            await commit.promise;

            expect(mocks.updateDeviceParam).toHaveBeenLastCalledWith('t1', 'd1', 'threshold', -12);
        }
    );

    it('does not reapply a newer preview after undo restores the saved truth at move time', async () => {
        savedDevice({ threshold: -24 });
        const commit = Promise.withResolvers<void>();
        let commitOptions: { onCommitted?: () => void } | undefined;
        mocks.executeUserAppAction.mockImplementationOnce((_action, options) => {
            commitOptions = options;
            return commit.promise;
        });

        setGlutenParamWithAudio('d1', 'threshold', -9);
        setGlutenParamWithAudio('d1', 'threshold', -30, true);
        await flushFrame();
        expect(mocks.engineValues.get('threshold')).toBe(-30);

        savedDevice({ threshold: -9 });
        mocks.updateDeviceParam('t1', 'd1', 'threshold', -9);
        commitOptions?.onCommitted?.();
        mocks.navigationRevision.value += 1;
        savedDevice({ threshold: -24 });
        mocks.updateDeviceParam('t1', 'd1', 'threshold', -24);

        commit.resolve();
        await commit.promise;

        expect(mocks.updateDeviceParam).toHaveBeenLastCalledWith('t1', 'd1', 'threshold', -24);
    });

    it('does not reapply a newer preview after an undo changes a linked source with the target absent', async () => {
        savedDevice({ amount: 80 });
        const commit = Promise.withResolvers<void>();
        mocks.executeUserAppAction.mockReturnValueOnce(commit.promise);

        setGlutenParamWithAudio('d1', 'threshold', -9);
        setGlutenParamWithAudio('d1', 'threshold', -20, true);
        await flushFrame();
        expect(mocks.engineValues.get('threshold')).toBe(-20);

        mocks.navigationRevision.value += 1;
        savedDevice({ amount: 50 });
        mocks.updateDeviceParam('t1', 'd1', 'amount', 50);

        commit.resolve();
        await commit.promise;

        expect(mocks.engineValues.get('threshold')).toBe(-22.5);
    });

    it('keeps a newer threshold preview when a refused Amount release re-derives it', async () => {
        savedDevice({ amount: 80, threshold: -33, ratio: 6.8 });
        const commit = Promise.withResolvers<void>();
        mocks.executeUserAppAction.mockReturnValueOnce(commit.promise);

        setGlutenParamWithAudio('d1', 'amount', 90);
        setGlutenParamWithAudio('d1', 'threshold', -20, true);
        await flushFrame();

        commit.resolve();
        await commit.promise;

        await vi.waitFor(() => {
            expect(getGlutenState('d1').patch.amount).toBe(80);
            expect(getGlutenState('d1').patch.threshold).toBe(-20);
            expect(mocks.engineValues.get('threshold')).toBe(-20);
        });
    });

    it('keeps a newer threshold preview when a successful Amount commit re-derives it', async () => {
        savedDevice({ amount: 80, threshold: -33, ratio: 6.8 });
        const commit = Promise.withResolvers<void>();
        mocks.executeUserAppAction.mockImplementationOnce((_action, options) => {
            void commit.promise.then(() => {
                savedDevice({ amount: 90, threshold: -36.5, ratio: 7.4 });
                mocks.updateDeviceParam('t1', 'd1', 'amount', 90);
                options?.onCommitted?.();
                return undefined;
            });
            return commit.promise;
        });

        setGlutenParamWithAudio('d1', 'amount', 90);
        setGlutenParamWithAudio('d1', 'threshold', -20, true);
        await flushFrame();

        commit.resolve();
        await commit.promise;

        await vi.waitFor(() => {
            expect(getGlutenState('d1').patch.amount).toBe(90);
            expect(getGlutenState('d1').patch.threshold).toBe(-20);
            expect(mocks.engineValues.get('threshold')).toBe(-20);
        });
    });

    it('keeps a newer Threshold preview when overlapping Amount commits save old linked values', async () => {
        savedDevice({ amount: 80, threshold: -12, ratio: 3 });
        const firstCommit = Promise.withResolvers<void>();
        const secondCommit = Promise.withResolvers<void>();
        mocks.executeUserAppAction
            .mockImplementationOnce((_action, options) => {
                void firstCommit.promise.then(() => {
                    savedDevice({ amount: 90, threshold: -36.5, ratio: 7.4 });
                    mocks.updateDeviceParam('t1', 'd1', 'amount', 90);
                    options?.onCommitted?.();
                    return undefined;
                });
                return firstCommit.promise;
            })
            .mockImplementationOnce((_action, options) => {
                void secondCommit.promise.then(() => {
                    savedDevice({ amount: 80, threshold: -33, ratio: 6.8 });
                    mocks.updateDeviceParam('t1', 'd1', 'amount', 80);
                    options?.onCommitted?.();
                    return undefined;
                });
                return secondCommit.promise;
            });

        setGlutenParamWithAudio('d1', 'amount', 90);
        setGlutenParamWithAudio('d1', 'amount', 80);
        setGlutenParamWithAudio('d1', 'threshold', -20, true);
        await flushFrame();

        firstCommit.resolve();
        await firstCommit.promise;
        secondCommit.resolve();
        await secondCommit.promise;

        expect(mocks.executeUserAppAction).toHaveBeenCalledTimes(2);
        await vi.waitFor(() => {
            expect(getGlutenState('d1').patch.amount).toBe(80);
            expect(getGlutenState('d1').patch.threshold).toBe(-20);
            expect(mocks.engineValues.get('threshold')).toBe(-20);
        });
    });

    it('keeps a newer Color preview when a refused VCA type release re-derives it', async () => {
        savedDevice({ vcaType: 2, vcaCharacter: 0.015 });
        const commit = Promise.withResolvers<void>();
        mocks.executeUserAppAction.mockReturnValueOnce(commit.promise);

        setGlutenParamWithAudio('d1', 'vcaType', 0);
        setGlutenParamWithAudio('d1', 'vcaCharacter', 0.012, true);
        await flushFrame();

        commit.resolve();
        await commit.promise;

        await vi.waitFor(() => {
            expect(getGlutenState('d1').patch.vcaType).toBe(2);
            expect(getGlutenState('d1').patch.vcaCharacter).toBe(0.012);
            expect(mocks.engineValues.get('vcaCharacter')).toBe(0.012);
        });
    });

    it('lets a Threshold release at saved truth win while a successful Amount commit is pending', async () => {
        savedDevice({ amount: 80, threshold: -33, ratio: 6.8 });
        const amountCommit = Promise.withResolvers<void>();
        const thresholdCommit = Promise.withResolvers<void>();
        mocks.executeUserAppAction
            .mockImplementationOnce((_action, options) => {
                void amountCommit.promise.then(() => {
                    savedDevice({ amount: 90, threshold: -36.5, ratio: 7.4 });
                    mocks.updateDeviceParam('t1', 'd1', 'amount', 90);
                    options?.onCommitted?.();
                    return undefined;
                });
                return amountCommit.promise;
            })
            .mockImplementationOnce((_action, options) => {
                void thresholdCommit.promise.then(() => {
                    savedDevice({ amount: 90, threshold: -33, ratio: 7.4 });
                    mocks.updateDeviceParam('t1', 'd1', 'threshold', -33);
                    options?.onCommitted?.();
                    return undefined;
                });
                return thresholdCommit.promise;
            });

        setGlutenParamWithAudio('d1', 'amount', 90);
        setGlutenParamWithAudio('d1', 'threshold', -33);

        amountCommit.resolve();
        await amountCommit.promise;
        thresholdCommit.resolve();
        await thresholdCommit.promise;

        expect(mocks.executeUserAppAction).toHaveBeenCalledTimes(2);
        expect(mocks.executeUserAppAction).toHaveBeenLastCalledWith(
            { type: 'setDeviceParameter', payload: { deviceId: 'd1', paramId: 'threshold', value: -33 } },
            expect.objectContaining({ onCommitted: expect.any(Function) })
        );
        await vi.waitFor(() => {
            expect(getGlutenState('d1').patch.amount).toBe(90);
            expect(getGlutenState('d1').patch.threshold).toBe(-33);
            expect(mocks.engineValues.get('threshold')).toBe(-33);
        });
    });

    it('lets a Color release at saved truth win while a successful VCA type commit is pending', async () => {
        savedDevice({ vcaType: 2, vcaCharacter: 0.015 });
        const typeCommit = Promise.withResolvers<void>();
        const colorCommit = Promise.withResolvers<void>();
        mocks.executeUserAppAction
            .mockImplementationOnce((_action, options) => {
                void typeCommit.promise.then(() => {
                    savedDevice({ vcaType: 0, vcaCharacter: 0 });
                    mocks.updateDeviceParam('t1', 'd1', 'vcaType', 0);
                    options?.onCommitted?.();
                    return undefined;
                });
                return typeCommit.promise;
            })
            .mockImplementationOnce((_action, options) => {
                void colorCommit.promise.then(() => {
                    savedDevice({ vcaType: 0, vcaCharacter: 0.015 });
                    mocks.updateDeviceParam('t1', 'd1', 'vcaCharacter', 0.015);
                    options?.onCommitted?.();
                    return undefined;
                });
                return colorCommit.promise;
            });

        setGlutenParamWithAudio('d1', 'vcaType', 0);
        setGlutenParamWithAudio('d1', 'vcaCharacter', 0.015);

        typeCommit.resolve();
        await typeCommit.promise;
        colorCommit.resolve();
        await colorCommit.promise;

        expect(mocks.executeUserAppAction).toHaveBeenCalledTimes(2);
        expect(mocks.executeUserAppAction).toHaveBeenLastCalledWith(
            { type: 'setDeviceParameter', payload: { deviceId: 'd1', paramId: 'vcaCharacter', value: 0.015 } },
            expect.objectContaining({ onCommitted: expect.any(Function) })
        );
        await vi.waitFor(() => {
            expect(getGlutenState('d1').patch.vcaType).toBe(0);
            expect(getGlutenState('d1').patch.vcaCharacter).toBe(0.015);
            expect(mocks.engineValues.get('vcaCharacter')).toBe(0.015);
        });
    });
});
