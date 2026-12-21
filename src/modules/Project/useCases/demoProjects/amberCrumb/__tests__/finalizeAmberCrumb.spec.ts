import { beforeEach, describe, expect, it, vi } from 'vitest';

import { finalizeAmberCrumb } from '../finalizeAmberCrumb';

import type { Track } from '#/modules/Arrangement/stores';
import type { AmberCrumbTracks } from '../createAmberCrumbTracks';

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn(),
    setDeviceState: vi.fn(),
    setTrackState: vi.fn(),
    finalizeTemplate: vi.fn(async () => {}),
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
    setDeviceState: mocks.setDeviceState,
    setTrackState: mocks.setTrackState,
}));
vi.mock('../../../projectTemplates/templateHelpers/addMarkers', () => ({ addMarkers: vi.fn() }));
vi.mock('../../../projectTemplates/templateHelpers/addSections', () => ({ addSections: vi.fn() }));
vi.mock('../../../projectTemplates/templateHelpers/createVca', () => ({ createVca: vi.fn(() => ({})) }));
vi.mock('../../../projectTemplates/templateHelpers/finalizeTemplate', () => ({
    finalizeTemplate: mocks.finalizeTemplate,
}));
vi.mock('../../../projectTemplates/templateHelpers/setChordProgression', () => ({ setChordProgression: vi.fn() }));
vi.mock('../../../projectTemplates/templateHelpers/setGroove', () => ({ setGroove: vi.fn() }));
vi.mock('../../../projectTemplates/templateHelpers/templateDeviceContent', () => ({
    templateDeviceContent: {
        read: () => ({
            stringSectionState: () => ({ version: 1, data: { instrumentId: 'cello' } }),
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

function celloDevice(): Device {
    return {
        id: 'cello-device',
        name: 'Cello Warmth',
        type: 'levain',
        bypassed: false,
        parameterValues: {},
    };
}

function amberCrumbTracks(toasterDevices: readonly Device[]): AmberCrumbTracks {
    const toasterPads = [{ track: track('toaster-pad-0'), padIndex: 0 }];
    return {
        masterTrack: track('master'),
        springBus: track('spring-bus'),
        tapeDelayBus: track('tape-delay-bus'),
        dustBus: track('dust-bus'),
        drumsBus: track('drums-bus'),
        keysBus: track('keys-bus'),
        textureBus: track('texture-bus'),
        dustBacteriaDeviceId: 'dust-bacteria-device',
        tapeDelayDeviceId: 'tape-delay-device',
        rhodesGrinderDeviceId: 'rhodes-grinder-device',
        feltPianoDeviceId: 'felt-piano-device',
        subSidechainId: 'sub-sidechain',
        toasterFolder: { ...track('toaster-folder'), devices: [...toasterDevices] },
        toasterPads,
        subBass: track('sub-bass'),
        ampedRhodes: track('amped-rhodes'),
        feltPiano: track('felt-piano'),
        fmBells: track('fm-bells'),
        karplusPluck: track('karplus-pluck'),
        celloWarmth: { ...track('cello-warmth'), devices: [celloDevice()] },
        grainCloud: track('grain-cloud'),
        grainStutter: track('grain-stutter'),
        orderedTracks: [track('ordered-track')],
    };
}

const committedTracks = [track('committed-track')];

describe('finalizeAmberCrumb device state seeding', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.setDeviceState.mockReturnValue(true);
        mocks.getTrackStoreState.mockReturnValue({ tracks: committedTracks, selectedTrackId: null });
    });

    it('seeds the authored Toaster state alongside the Levain cello state', async () => {
        const tracks = amberCrumbTracks([toasterDevice()]);

        await finalizeAmberCrumb(tracks);

        expect(mocks.setTrackState).toHaveBeenCalledWith({
            tracks: tracks.orderedTracks,
            selectedTrackId: 'amped-rhodes',
        });
        expect(mocks.setDeviceState).toHaveBeenCalledWith({
            deviceId: 'cello-device',
            state: { version: 1, data: { instrumentId: 'cello' } },
        });
        expect(mocks.setDeviceState).toHaveBeenCalledWith({
            deviceId: 'toaster-device',
            state: { version: 1, data: { kit: 'authored' } },
        });
        expect(mocks.setDeviceState).toHaveBeenCalledTimes(2);
        expect(mocks.finalizeTemplate).toHaveBeenCalledWith(
            expect.objectContaining({ tracks: committedTracks, selectTrackId: 'amped-rhodes' })
        );
    });

    it('leaves an existing recorded Toaster deviceState alone', async () => {
        const existing = { version: 1, data: { kit: 'recorded' } };
        const tracks = amberCrumbTracks([toasterDevice(existing)]);

        await finalizeAmberCrumb(tracks);

        expect(mocks.setDeviceState).toHaveBeenCalledWith({
            deviceId: 'cello-device',
            state: { version: 1, data: { instrumentId: 'cello' } },
        });
        expect(mocks.setDeviceState).not.toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'toaster-device' }));
        expect(mocks.finalizeTemplate).toHaveBeenCalledTimes(1);
    });

    it('refuses a Toaster folder with no device to carry its state', async () => {
        await expect(finalizeAmberCrumb(amberCrumbTracks([]))).rejects.toThrow(
            'The "toaster-folder" folder has no device to carry its Toaster state.'
        );
    });

    it('refuses a Toaster missing from the committed track state', async () => {
        mocks.setDeviceState.mockImplementation(({ deviceId }: { deviceId: string }) => deviceId !== 'toaster-device');

        await expect(finalizeAmberCrumb(amberCrumbTracks([toasterDevice()]))).rejects.toThrow(
            'The "toaster-folder" Toaster is missing from the committed track state.'
        );
    });

    it('refuses when the Amber Crumb tracks were not committed', async () => {
        mocks.getTrackStoreState.mockReturnValue(null);

        await expect(finalizeAmberCrumb(amberCrumbTracks([toasterDevice()]))).rejects.toThrow(
            'The Amber Crumb tracks were not committed.'
        );
    });
});
