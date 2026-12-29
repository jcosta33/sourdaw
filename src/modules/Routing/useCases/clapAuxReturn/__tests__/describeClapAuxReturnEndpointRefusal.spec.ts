import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type Device, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import { type ClapAuxReturn } from '../../../events/routingAppActions';
import { type ClapDetectorRoute } from '../../../models/ClapDetectorRoute';
import { clapAuxReturnStore } from '../../../stores/clapAuxReturnStore';
import { sidechainStore } from '../../../stores/sidechainStore';
import { describeClapAuxReturnEndpointRefusal } from '../describeClapAuxReturnEndpointRefusal';

const INSTRUMENT_TRACK_ID = 'instrument';
const RECEIVING_BUS_ID = 'return';
const KEY_TRACK_ID = 'keys';
const DETECTOR_DEVICE_ID = 'clap-device';
const INSTRUMENT_PLUGIN_ID = 'harness-fx-clap';

const instrumentDevice: Device = {
    id: DETECTOR_DEVICE_ID,
    name: 'Harness',
    type: 'external-plugin',
    bypassed: false,
    parameterValues: {},
    externalPluginId: INSTRUMENT_PLUGIN_ID,
    externalInstanceId: 'loaded-a',
};

const savedDetectorRoute: ClapDetectorRoute = {
    id: 'detector-route',
    sourceTrackId: KEY_TRACK_ID,
    targetTrackId: INSTRUMENT_TRACK_ID,
    targetDeviceId: DETECTOR_DEVICE_ID,
    clapDetector: {
        pluginId: INSTRUMENT_PLUGIN_ID,
        descriptorId: 'com.sourdaw.harness-fx.detector',
        sourceChannel: 'right',
        portId: 47,
    },
};

const proposedReturn: ClapAuxReturn = {
    sourceTrackId: INSTRUMENT_TRACK_ID,
    deviceId: DETECTOR_DEVICE_ID,
    pluginId: INSTRUMENT_PLUGIN_ID,
    direction: 'output',
    portId: 12,
    busId: RECEIVING_BUS_ID,
};

function setRoutingProject(): void {
    trackStore.set({
        tracks: [
            {
                ...createTrack({
                    id: INSTRUMENT_TRACK_ID,
                    name: 'Instrument',
                    kind: 'midi',
                    withoutDefaultDevice: true,
                }),
                devices: [instrumentDevice],
            },
            {
                ...createTrack({ id: RECEIVING_BUS_ID, name: 'Return', kind: 'bus' }),
                outputId: KEY_TRACK_ID,
            },
            createTrack({
                id: KEY_TRACK_ID,
                name: 'Keys',
                kind: 'midi',
                withoutDefaultDevice: true,
            }),
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
}

describe('describeClapAuxReturnEndpointRefusal', () => {
    beforeEach(() => {
        setRoutingProject();
        clapAuxReturnStore.set({ routesByBusId: {} });
        sidechainStore.set({ routes: [], clapDetectorRoute: savedDetectorRoute });
    });

    afterEach(() => {
        sidechainStore.set({ routes: [] });
        clapAuxReturnStore.set({ routesByBusId: {} });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('includes the saved CLAP detector route in the routing-cycle guard', () => {
        expect(describeClapAuxReturnEndpointRefusal(proposedReturn)).toBe(
            'This auxiliary return would create a routing cycle.'
        );

        sidechainStore.set({ routes: [] });

        expect(describeClapAuxReturnEndpointRefusal(proposedReturn)).toBeNull();
    });
});
