import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, sanitizeTrackSnapshot, trackStore } from '#/modules/Arrangement/stores';
import { setDeviceParameter } from '#/modules/Arrangement/useCases';

import { defaultMidiLearnState, midiLearnStore } from '../../stores/midiLearnStore';
import { handleMidiMessage } from '../midiLearn/handleMidiMessage';
import { type MidiLearnDependencies, setMidiLearnDependencies } from '../midiLearn/midiLearnDependencies';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: vi.fn(),
}));

const unused = () => {
    throw new Error('Not part of a device-parameter mapping');
};

describe('a controller mapped to Gluten Amount', () => {
    beforeEach(() => {
        configureAutomergeStoragePort(null);
        trackStore.set({
            ...defaultTrackState,
            tracks: sanitizeTrackSnapshot({
                tracks: [
                    {
                        id: 'bus-1',
                        name: 'Drum Bus',
                        kind: 'bus',
                        devices: [
                            {
                                id: 'gluten-1',
                                name: 'Gluten',
                                type: 'gluten',
                                bypassed: false,
                                parameterValues: { amount: 50, threshold: -18, ratio: 4 },
                            },
                        ],
                    },
                ],
            }).tracks,
        });
        midiLearnStore.set({
            ...defaultMidiLearnState,
            mappings: [
                {
                    id: 'mapping-1',
                    channel: 0,
                    cc: 20,
                    targetType: 'deviceParam',
                    deviceId: 'gluten-1',
                    paramId: 'amount',
                    minValue: 0,
                    maxValue: 100,
                },
            ],
        });
        const dependencies: MidiLearnDependencies = {
            setDeviceParameter,
            setTrackGainArrangement: unused,
            setTrackPanArrangement: unused,
            setFermenterMappedParam: unused,
            findFermenterDevice: unused,
            recordAutomationValue: unused,
            getTransportIsPlaying: unused,
            getTransportPlayheadPosition: unused,
            getAllTracks: unused,
            resolveDeviceParameterRange: unused,
            resolveFermenterParameterRange: unused,
        };
        setMidiLearnDependencies(dependencies);
    });

    afterEach(() => {
        midiLearnStore.set(defaultMidiLearnState);
        trackStore.set(defaultTrackState);
    });

    it('saves Threshold and Ratio with the Amount the controller sends', () => {
        handleMidiMessage(0, 20, 127);

        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual({
            amount: 100,
            threshold: -40,
            ratio: 8,
        });
    });
});
