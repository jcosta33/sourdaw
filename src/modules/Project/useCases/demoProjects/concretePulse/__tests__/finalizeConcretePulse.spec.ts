import { beforeEach, describe, expect, it, vi } from 'vitest';

import { finalizeConcretePulse } from '../finalizeConcretePulse';

import type { Track } from '#/modules/Arrangement/stores';
import type { ConcretePulseTracks } from '../createConcretePulseTracks';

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
vi.mock('../../../projectTemplates/templateHelpers/finalizeTemplate', () => ({
    finalizeTemplate: mocks.finalizeTemplate,
}));
vi.mock('../../../projectTemplates/templateHelpers/setChordProgression', () => ({ setChordProgression: vi.fn() }));
vi.mock('../../../projectTemplates/templateHelpers/setGroove', () => ({ setGroove: vi.fn() }));
vi.mock('../../../projectTemplates/templateHelpers/templateDeviceContent', () => ({
    templateDeviceContent: {
        read: () => ({ toasterDeviceState: () => ({ version: 1, data: { kit: 'authored' } }) }),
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

function concretePulseTracks(toasterDevices: readonly Device[]): ConcretePulseTracks {
    const trackWithId = (id: string) => track(id);
    return {
        masterTrack: trackWithId('master'),
        reverbBus: trackWithId('reverb-bus'),
        delayBus: trackWithId('delay-bus'),
        parallelDrumBus: trackWithId('parallel-drum-bus'),
        proofBus: trackWithId('proof-bus'),
        drumFolder: trackWithId('drum-folder'),
        kick: trackWithId('kick'),
        clap: trackWithId('clap'),
        closedHat: trackWithId('closed-hat'),
        openHat: trackWithId('open-hat'),
        cowbell: trackWithId('cowbell'),
        percussion: trackWithId('percussion'),
        toasterFolder: { ...trackWithId('toaster-folder'), devices: [...toasterDevices] },
        toasterPads: [trackWithId('toaster-pad-0')],
        bass: trackWithId('bass'),
        bassSidechainId: 'bass-sidechain',
        melodicFolder: trackWithId('melodic-folder'),
        sequence: trackWithId('sequence'),
        dubChords: trackWithId('dub-chords'),
        chordSidechainId: 'chord-sidechain',
        showcaseFolder: trackWithId('showcase-folder'),
        subHarmonics: trackWithId('sub-harmonics'),
        subSidechainId: 'sub-sidechain',
        glassBells: trackWithId('glass-bells'),
        naanSitar: trackWithId('naan-sitar'),
        pullmanOrgan: trackWithId('pullman-organ'),
        levainStrings: trackWithId('levain-strings'),
        stringsSidechainId: 'strings-sidechain',
        grandBoulePiano: trackWithId('grand-boule-piano'),
        textureFolder: trackWithId('texture-folder'),
        atmosphere: trackWithId('atmosphere'),
        metal: trackWithId('metal'),
    };
}

const committedTracks = [track('committed-track')];

describe('finalizeConcretePulse Toaster state seeding', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.setDeviceState.mockReturnValue(true);
        mocks.getTrackStoreState.mockReturnValue({ tracks: committedTracks, selectedTrackId: null });
    });

    it('seeds the authored Toaster state when the template device has none', async () => {
        const tracks = concretePulseTracks([toasterDevice()]);

        await finalizeConcretePulse(tracks);

        expect(mocks.setDeviceState).toHaveBeenCalledWith({
            deviceId: 'toaster-device',
            state: { version: 1, data: { kit: 'authored' } },
        });
        expect(mocks.finalizeTemplate).toHaveBeenCalledWith(
            expect.objectContaining({ tracks: committedTracks, selectTrackId: 'sequence' })
        );
    });

    it('leaves an existing recorded deviceState alone', async () => {
        const existing = { version: 1, data: { kit: 'recorded' } };
        const tracks = concretePulseTracks([toasterDevice(existing)]);

        await finalizeConcretePulse(tracks);

        expect(mocks.setDeviceState).not.toHaveBeenCalled();
        expect(mocks.finalizeTemplate).toHaveBeenCalledTimes(1);
    });

    it('refuses a Toaster folder with no device to carry its state', async () => {
        await expect(finalizeConcretePulse(concretePulseTracks([]))).rejects.toThrow(
            'The "toaster-folder" folder has no device to carry its Toaster state.'
        );
    });

    it('refuses a Toaster missing from the committed track state', async () => {
        mocks.setDeviceState.mockReturnValue(false);

        await expect(finalizeConcretePulse(concretePulseTracks([toasterDevice()]))).rejects.toThrow(
            'The "toaster-folder" Toaster is missing from the committed track state.'
        );
    });

    it('refuses when the Concrete Pulse tracks were not committed', async () => {
        mocks.getTrackStoreState.mockReturnValue(undefined);

        await expect(finalizeConcretePulse(concretePulseTracks([toasterDevice()]))).rejects.toThrow(
            'The Concrete Pulse tracks were not committed.'
        );
    });
});
