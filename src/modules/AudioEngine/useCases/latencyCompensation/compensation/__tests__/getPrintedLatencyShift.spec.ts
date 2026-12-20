import { describe, expect, it } from 'vitest';

import { getPrintedLatencyShift } from '../getPrintedLatencyShift';
import { type LatencyCompensationInput } from '../LatencyCompensationInput';

function makeTrack(id: string, outputId: string, deviceIds: string[] = []) {
    return {
        id,
        outputId,
        devices: deviceIds.map((deviceId) => ({
            id: deviceId,
            name: deviceId,
            type: 'knead',
            bypassed: false,
            parameterValues: {},
        })),
        sends: [],
    };
}

/** The session is 250 ms deep through `deepest`. `bus` adds 100 ms downstream of `routed`, and `inline` carries 40 ms of its own. */
const SESSION: LatencyCompensationInput = {
    tracks: [
        makeTrack('plain', 'hw_out'),
        makeTrack('routed', 'bus'),
        makeTrack('bus', 'hw_out', ['bus-device']),
        makeTrack('inline', 'hw_out', ['inline-device']),
        makeTrack('deepest', 'hw_out', ['deepest-device']),
    ],
    routes: [],
    deviceLatencyMs: new Map([
        ['deepest-device', 250],
        ['bus-device', 100],
        ['inline-device', 40],
    ]),
};

describe('getPrintedLatencyShift', () => {
    it.each([
        // Compensation plus own devices: the session depth less what lies downstream.
        { trackId: 'plain', seconds: 0.25 },
        { trackId: 'routed', seconds: 0.15 },
        { trackId: 'inline', seconds: 0.25 },
        { trackId: 'deepest', seconds: 0.25 },
        { trackId: 'bus', seconds: 0.25 },
    ])('is $seconds s for $trackId', ({ trackId, seconds }) => {
        expect(getPrintedLatencyShift(trackId, SESSION)).toBeCloseTo(seconds, 10);
    });

    it('leaves out what the print does not carry', () => {
        expect(getPrintedLatencyShift('inline', SESSION, ['knead'])).toBeCloseTo(0.21, 10);
    });
});
