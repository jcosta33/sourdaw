import { beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { type AppAction } from '#/utils/handlerContract';

import { grinderStore } from '../../../stores/grinderStore';
import { moveGrinderPedalInChainWithAudio } from '../moveGrinderPedalInChainWithAudio';

const batch = vi.hoisted(() =>
    vi.fn(async (actions: readonly AppAction[], options?: Record<string, unknown>) => ({
        status: 'written',
        actions,
        options,
    }))
);

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppActionBatch: batch,
}));

describe('moveGrinderPedalInChainWithAudio', () => {
    const device_id = 'device-1';
    const deps = {
        getAllTracks: vi.fn(),
        updateDeviceParam: vi.fn(),
        updateDevicePatch: vi.fn(),
        persistDeviceParam: vi.fn(),
        resolveEligibleDeviceWriteTarget: vi.fn(),
    };

    function parameterPayloads(actions: readonly AppAction[]) {
        return actions.flatMap((action) => (action.type === 'setDeviceParameter' ? [action.payload] : []));
    }

    function setChain(parameterValues: Record<string, number>, options?: { frozen?: boolean; type?: string }) {
        deps.getAllTracks.mockReturnValue([
            {
                id: 'track-1',
                frozen: options?.frozen ?? false,
                devices: [{ id: device_id, type: options?.type ?? 'grinder', parameterValues }],
            },
        ]);
    }

    beforeEach(() => {
        vi.clearAllMocks();
        grinderStore.set({});
        batch.mockImplementation(async (actions: readonly AppAction[], options?: Record<string, unknown>) => ({
            status: 'written',
            actions,
            options,
        }));
        deps.resolveEligibleDeviceWriteTarget.mockReturnValue({
            status: 'eligible',
            trackId: 'track-1',
            deviceId: device_id,
        });
        setChain({
            preCompressorOrder: 0,
            preCompressorEnabled: 1,
            preOverdriveOrder: 1,
            preOverdriveEnabled: 1,
        });
        injectDependencies(moveGrinderPedalInChainWithAudio, deps);
    });

    it('commits a left pre-chain move as one guarded setDeviceParameter batch', async () => {
        await moveGrinderPedalInChainWithAudio(device_id, false, 'overdrive', 'left');

        expect(batch).toHaveBeenCalledTimes(1);
        const [actions, options] = batch.mock.calls[0]!;
        expect(options).toMatchObject({
            source: 'manual',
            groupLabel: 'Move Grinder Overdrive left',
        });
        expect(options?.groupId).toEqual(expect.any(String));
        const payloads = parameterPayloads(actions);
        expect(payloads.map((payload) => payload.paramId)).toEqual([
            'preCompressorOrder',
            'preOverdriveOrder',
            'preDistortionOrder',
            'preFuzzOrder',
        ]);
        expect(payloads[0]).toMatchObject({
            deviceId: device_id,
            value: 1,
            expectedTrackId: 'track-1',
            expectedDeviceType: 'grinder',
            expectedDeviceIds: [device_id],
            expectedTrackFrozen: false,
            expectedValuePresent: true,
            expectedValue: 0,
        });
        expect(payloads[1]).toMatchObject({ value: 0, expectedValuePresent: true, expectedValue: 1 });
        expect(payloads[2]).toMatchObject({ value: 2, expectedValuePresent: false });
        expect(payloads[3]).toMatchObject({ value: 3, expectedValuePresent: false });
        expect(deps.updateDeviceParam).not.toHaveBeenCalled();
        expect(deps.persistDeviceParam).not.toHaveBeenCalled();
    });

    it('commits a right post-chain move with post-prefixed order keys only', async () => {
        setChain({
            postFuzzOrder: 0,
            postFuzzEnabled: 1,
            postCompressorOrder: 1,
            postCompressorEnabled: 1,
        });

        await moveGrinderPedalInChainWithAudio(device_id, true, 'fuzz', 'right');

        expect(batch).toHaveBeenCalledTimes(1);
        const [actions, options] = batch.mock.calls[0]!;
        expect(options?.groupLabel).toBe('Move Grinder Fuzz right');
        const payloads = parameterPayloads(actions);
        expect(payloads.every((payload) => payload.paramId.startsWith('post'))).toBe(true);
        expect(payloads.find((payload) => payload.paramId === 'postCompressorOrder')).toMatchObject({
            value: 0,
            expectedValue: 1,
            expectedValuePresent: true,
        });
        expect(payloads.find((payload) => payload.paramId === 'postFuzzOrder')).toMatchObject({
            value: 1,
            expectedValue: 0,
            expectedValuePresent: true,
        });
    });

    it('does nothing when the pedal has no supported swap partner in that direction', async () => {
        setChain({
            preOverdriveOrder: 0,
            preOverdriveEnabled: 1,
            preCompressorOrder: 1,
            preCompressorEnabled: 1,
        });

        await moveGrinderPedalInChainWithAudio(device_id, false, 'overdrive', 'left');

        expect(batch).not.toHaveBeenCalled();
    });

    it.each([
        ['frozen track', false],
        ['replaced device type', true],
    ])('does nothing for a %s', async (_label, replaceType) => {
        if (replaceType) {
            setChain(
                {
                    preCompressorOrder: 0,
                    preCompressorEnabled: 1,
                    preOverdriveOrder: 1,
                    preOverdriveEnabled: 1,
                },
                { type: 'bacteria' }
            );
        } else {
            setChain(
                {
                    preCompressorOrder: 0,
                    preCompressorEnabled: 1,
                    preOverdriveOrder: 1,
                    preOverdriveEnabled: 1,
                },
                { frozen: true }
            );
        }

        await moveGrinderPedalInChainWithAudio(device_id, false, 'overdrive', 'left');

        expect(batch).not.toHaveBeenCalled();
    });

    it('does nothing when the device is missing or the store has no eligible write target', async () => {
        deps.resolveEligibleDeviceWriteTarget.mockReturnValue({ status: 'missing' });
        await moveGrinderPedalInChainWithAudio(device_id, false, 'overdrive', 'left');
        expect(batch).not.toHaveBeenCalled();

        deps.resolveEligibleDeviceWriteTarget.mockReturnValue({
            status: 'eligible',
            trackId: 'track-1',
            deviceId: device_id,
        });
        deps.getAllTracks.mockReturnValue([]);
        await moveGrinderPedalInChainWithAudio(device_id, false, 'overdrive', 'left');
        expect(batch).not.toHaveBeenCalled();
    });
});
