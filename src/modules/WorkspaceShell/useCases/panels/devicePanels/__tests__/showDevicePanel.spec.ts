import { beforeEach, describe, it, expect, vi } from 'vitest';

const { emit } = vi.hoisted(() => ({ emit: vi.fn() }));

vi.mock('#/infra/di/inject', () => ({
    inject:
        <T extends Record<string, unknown>>(deps: T) =>
        (factory: (d: T) => unknown) =>
            factory(
                Object.fromEntries(Object.keys(deps).map((key) => [key, { emit, on: vi.fn(() => () => {}) }])) as T
            ),
}));
import { showDevicePanel } from '../showDevicePanel';

describe('showDevicePanel', () => {
    beforeEach(() => {
        emit.mockClear();
    });

    it('emits panel.showDevice with the device type and id', () => {
        showDevicePanel('compressor', 'device-1');

        expect(emit.mock.calls).toEqual([['panel.showDevice', { deviceType: 'compressor', deviceId: 'device-1' }]]);
    });

    it('emits a null device id for the type-level panel', () => {
        showDevicePanel('compressor', null);

        expect(emit.mock.calls).toEqual([['panel.showDevice', { deviceType: 'compressor', deviceId: null }]]);
    });
});
