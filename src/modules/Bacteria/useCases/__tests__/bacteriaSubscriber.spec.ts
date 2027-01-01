import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    hydrate: vi.fn(),
    setBacteriaModAssignments: vi.fn(),
    push: vi.fn(),
    resolveTarget: vi.fn(() => ({ status: 'eligible' })),
}));

vi.mock('#/modules/Arrangement/stores', () => ({
    resolveEligibleDeviceWriteTarget: mocks.resolveTarget,
}));

vi.mock('../hydrateBacteriaModAssignmentsFromProject', () => ({
    hydrateBacteriaModAssignmentsFromProject: mocks.hydrate,
}));

vi.mock('../../stores/bacteriaStore', () => ({
    setBacteriaModAssignments: mocks.setBacteriaModAssignments,
}));

vi.mock('../bacteriaParamBridge/pushBacteriaModAssignmentsToEngine', () => ({
    pushBacteriaModAssignmentsToEngine: mocks.push,
}));

import { initBacteriaSubscribers } from '../bacteriaSubscriber';

type LoadedPayload = { deviceId: string; deviceType: string };

function setUp() {
    let loaded: ((payload: LoadedPayload) => void) | undefined;
    const unsubscribe = vi.fn();
    const eventBus = {
        on: vi.fn((_event: 'audioDevice.loaded', handler: typeof loaded) => {
            loaded = handler;
            return unsubscribe;
        }),
    };
    const stop = initBacteriaSubscribers({ eventBus, logger: { info: vi.fn() } });
    return { emit: (payload: LoadedPayload) => loaded?.(payload), stop, unsubscribe };
}

describe('initBacteriaSubscribers', () => {
    it('ignores a stale load for a device that cannot accept writes', () => {
        mocks.resolveTarget.mockReturnValueOnce({ status: 'missing' });
        mocks.hydrate.mockClear();
        mocks.setBacteriaModAssignments.mockClear();
        mocks.push.mockClear();
        const { emit, stop } = setUp();

        emit({ deviceId: 'removed', deviceType: 'bacteria' });

        expect(mocks.hydrate).not.toHaveBeenCalled();
        expect(mocks.setBacteriaModAssignments).not.toHaveBeenCalled();
        expect(mocks.push).not.toHaveBeenCalled();
        stop();
    });

    it('re-applies the project modulation-routing table once a bacteria device loads', () => {
        mocks.hydrate.mockReturnValue([{ sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true }]);
        const { emit, stop, unsubscribe } = setUp();

        emit({ deviceId: 'bacteria-1', deviceType: 'bacteria' });

        expect(mocks.setBacteriaModAssignments).toHaveBeenCalledExactlyOnceWith('bacteria-1', [
            { sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true },
        ]);
        expect(mocks.push).toHaveBeenCalledExactlyOnceWith('bacteria-1', [
            { sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true },
        ]);
        stop();
        expect(unsubscribe).toHaveBeenCalledOnce();
    });

    it('ignores a device family other than bacteria', () => {
        mocks.hydrate.mockClear();
        mocks.setBacteriaModAssignments.mockClear();
        mocks.push.mockClear();
        const { emit } = setUp();

        emit({ deviceId: 'toaster-1', deviceType: 'toaster' });

        expect(mocks.hydrate).not.toHaveBeenCalled();
        expect(mocks.setBacteriaModAssignments).not.toHaveBeenCalled();
        expect(mocks.push).not.toHaveBeenCalled();
    });

    it('does nothing for a bacteria device with no persisted deviceState', () => {
        mocks.hydrate.mockClear();
        mocks.setBacteriaModAssignments.mockClear();
        mocks.push.mockClear();
        mocks.hydrate.mockReturnValue(null);
        const { emit } = setUp();

        emit({ deviceId: 'bacteria-2', deviceType: 'bacteria' });

        expect(mocks.setBacteriaModAssignments).not.toHaveBeenCalled();
        expect(mocks.push).not.toHaveBeenCalled();
    });
});
