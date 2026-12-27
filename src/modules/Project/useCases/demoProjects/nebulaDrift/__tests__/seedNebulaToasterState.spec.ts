import { beforeEach, describe, expect, it, vi } from 'vitest';

import { seedNebulaToasterState } from '../seedNebulaToasterState';

import type { Track } from '#/modules/Arrangement/stores';

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn(),
    setDeviceState: vi.fn(),
    setTrackState: vi.fn(),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    getTrackStoreState: mocks.getTrackStoreState,
    setDeviceState: mocks.setDeviceState,
    setTrackState: mocks.setTrackState,
}));
vi.mock('../../../projectTemplates/templateHelpers/templateDeviceContent', () => ({
    templateDeviceContent: {
        read: () => ({
            toasterDeviceState: () => ({ version: 1, data: { kit: 'authored' } }),
        }),
    },
}));

type Device = Track['devices'][number];

function track(id: string): Track {
    return { id, name: id, devices: [] } as unknown as Track;
}

function toasterDevice(deviceState?: Device['deviceState']): Device {
    const device: Device = {
        id: 'toaster-device',
        name: 'Toaster',
        type: 'toaster',
        bypassed: false,
        parameterValues: {},
    };
    if (deviceState !== undefined) {
        device.deviceState = deviceState;
    }
    return device;
}

function toasterFolder(devices: readonly Device[]): Track {
    return { ...track('toaster-folder'), name: '⚡ Toaster Kit', devices: [...devices] };
}

const tracks = [track('other-track')];
const committedTracks = [track('committed-track')];

describe('seedNebulaToasterState', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.setDeviceState.mockReturnValue(true);
        mocks.getTrackStoreState.mockReturnValue({ tracks: committedTracks, selectedTrackId: null });
    });

    it('commits the tracks and seeds the authored Toaster state when the device has none', () => {
        const folder = toasterFolder([toasterDevice()]);

        const result = seedNebulaToasterState(tracks, folder, 'lead-track');

        expect(mocks.setTrackState).toHaveBeenCalledWith({ tracks, selectedTrackId: 'lead-track' });
        expect(mocks.setDeviceState).toHaveBeenCalledWith({
            deviceId: 'toaster-device',
            state: { version: 1, data: { kit: 'authored' } },
        });
        expect(result).toBe(committedTracks);
    });

    it('keeps an existing recorded Toaster deviceState', () => {
        const existing = { version: 1, data: { kit: 'recorded' } };
        const folder = toasterFolder([toasterDevice(existing)]);

        seedNebulaToasterState(tracks, folder, 'lead-track');

        expect(mocks.setDeviceState).not.toHaveBeenCalled();
    });

    it('refuses a Toaster folder with no device to carry its state', () => {
        expect(() => seedNebulaToasterState(tracks, toasterFolder([]), 'lead-track')).toThrow(
            'The "⚡ Toaster Kit" folder has no device to carry its Toaster state.'
        );
    });

    it('refuses a Toaster missing from the committed track state', () => {
        mocks.setDeviceState.mockReturnValue(false);

        expect(() => seedNebulaToasterState(tracks, toasterFolder([toasterDevice()]), 'lead-track')).toThrow(
            'The "⚡ Toaster Kit" Toaster is missing from the committed track state.'
        );
    });

    it('refuses when the Nebula Drift tracks were not committed', () => {
        mocks.getTrackStoreState.mockReturnValue(null);

        expect(() => seedNebulaToasterState(tracks, toasterFolder([toasterDevice()]), 'lead-track')).toThrow(
            'The Nebula Drift tracks were not committed.'
        );
    });
});
