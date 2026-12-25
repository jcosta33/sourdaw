import { describe, expect, it } from 'vitest';

import { getOutputRouteDelayMs } from '../getOutputRouteDelayMs';
import { getOutputRouteDelaySeconds } from '../getOutputRouteDelaySeconds';
import { getSendRouteDelayMs } from '../getSendRouteDelayMs';
import { getSendRouteDelaySeconds } from '../getSendRouteDelaySeconds';
import { getStripDownstreamLatenciesMs } from '../getStripDownstreamLatenciesMs';
import { getStripRouteDelays } from '../getStripRouteDelays';
import { type LatencyCompensationInput } from '../LatencyCompensationInput';
import { roundRouteDelayToWholeFrames } from '../roundRouteDelayToWholeFrames';

function makeDevice(id: string, type = 'knead', bypassed = false) {
    return { id, name: id, type, bypassed, parameterValues: {} };
}

function makeTrack(params: {
    id: string;
    outputId?: string;
    devices?: ReturnType<typeof makeDevice>[];
    sends?: Array<{ busId: string; level?: number; preFader?: boolean }>;
}) {
    return {
        id: params.id,
        outputId: params.outputId ?? 'hw_out',
        devices: params.devices ?? [],
        sends: (params.sends ?? []).map((send) => ({
            busId: send.busId,
            level: send.level ?? 1,
            preFader: send.preFader ?? false,
        })),
    };
}

describe('getRouteDelay', () => {
    it('returns zero for equal-latency routes', () => {
        const input: LatencyCompensationInput = {
            tracks: [
                makeTrack({ id: 'left', outputId: 'hw_out' }),
                makeTrack({ id: 'right', outputId: 'hw_out', sends: [{ busId: 'fx-bus' }] }),
                makeTrack({ id: 'fx-bus', outputId: 'hw_out' }),
            ],
            routes: [],
            deviceLatencyMs: new Map(),
        };

        expect(getOutputRouteDelayMs('right', input)).toBe(0);
        expect(getSendRouteDelayMs('right', 'fx-bus', input)).toBe(0);
        expect(getOutputRouteDelaySeconds('right', 48_000, { input })).toBe(0);
    });

    it('holds back a track direct output to match its asymmetric latent send (6 ms / 288 frames at 48 kHz)', () => {
        const input: LatencyCompensationInput = {
            tracks: [
                makeTrack({ id: 'left', outputId: 'hw_out' }),
                makeTrack({ id: 'right', outputId: 'hw_out', sends: [{ busId: 'fx-bus' }] }),
                makeTrack({ id: 'fx-bus', outputId: 'hw_out', devices: [makeDevice('bus-comp')] }),
            ],
            routes: [],
            deviceLatencyMs: new Map([['bus-comp', 6]]),
        };

        expect(getOutputRouteDelayMs('right', input)).toBe(6);
        expect(getSendRouteDelayMs('right', 'fx-bus', input)).toBe(0);
        expect(getOutputRouteDelaySeconds('right', 48_000, { input })).toBe(288 / 48_000);
        expect(getSendRouteDelaySeconds('right', 'fx-bus', 48_000, { input })).toBe(0);
    });

    it('returns zero when the latent device on the bus is bypassed', () => {
        const input: LatencyCompensationInput = {
            tracks: [
                makeTrack({ id: 'right', outputId: 'hw_out', sends: [{ busId: 'fx-bus' }] }),
                makeTrack({ id: 'fx-bus', outputId: 'hw_out', devices: [makeDevice('bus-comp', 'knead', true)] }),
            ],
            routes: [],
            deviceLatencyMs: new Map([['bus-comp', 6]]),
        };

        expect(getOutputRouteDelayMs('right', input)).toBe(0);
        expect(getOutputRouteDelaySeconds('right', 48_000, { input })).toBe(0);
    });

    it('computes nested bus chains (A -> B -> C plus send -> D) in one strip walk', () => {
        const input: LatencyCompensationInput = {
            tracks: [
                makeTrack({ id: 'track-a', outputId: 'bus-b', sends: [{ busId: 'bus-d' }] }),
                makeTrack({ id: 'bus-b', outputId: 'bus-c', devices: [makeDevice('dev-b')] }),
                makeTrack({ id: 'bus-c', outputId: 'hw_out', devices: [makeDevice('dev-c')] }),
                makeTrack({ id: 'bus-d', outputId: 'hw_out', devices: [makeDevice('dev-d')] }),
            ],
            routes: [],
            deviceLatencyMs: new Map([
                ['dev-b', 4],
                ['dev-c', 10],
                ['dev-d', 20],
            ]),
        };

        const downstream = getStripDownstreamLatenciesMs('track-a', input);
        expect(downstream.outputDownstreamMs).toBe(14);
        expect(downstream.sendDownstreamMsByBusId.get('bus-d')).toBe(20);
        expect(downstream.maxDownstreamMs).toBe(20);

        const delays = getStripRouteDelays('track-a', 48_000, { input });
        expect(delays.outputDelaySeconds).toBe(288 / 48_000);
        expect(delays.sendDelaySecondsByBusId.get('bus-d')).toBe(0);
    });

    it('holds back direct output and shallower send when a sidechain route is deeper', () => {
        const input: LatencyCompensationInput = {
            tracks: [
                makeTrack({ id: 'kick', outputId: 'hw_out', sends: [{ busId: 'room' }] }),
                makeTrack({ id: 'room', outputId: 'hw_out', devices: [makeDevice('room-fx')] }),
                makeTrack({ id: 'bass', outputId: 'hw_out', devices: [makeDevice('bass-comp')] }),
            ],
            routes: [
                {
                    id: 'sc-kick-bass',
                    sourceTrackId: 'kick',
                    targetTrackId: 'bass',
                    targetDeviceId: 'bass-comp',
                    targetParameterId: 'sidechain-in',
                    gain: 1,
                },
            ],
            deviceLatencyMs: new Map([
                ['room-fx', 5],
                ['bass-comp', 15],
            ]),
        };

        expect(getOutputRouteDelayMs('kick', input)).toBe(15);
        expect(getSendRouteDelayMs('kick', 'room', input)).toBe(10);
    });

    it('terminates on routing cycles without infinite recursion', () => {
        const input: LatencyCompensationInput = {
            tracks: [
                makeTrack({ id: 'a', outputId: 'b', sends: [{ busId: 'c' }] }),
                makeTrack({ id: 'b', outputId: 'a', devices: [makeDevice('dev-b')] }),
                makeTrack({ id: 'c', outputId: 'hw_out', devices: [makeDevice('dev-c')] }),
            ],
            routes: [],
            deviceLatencyMs: new Map([
                ['dev-b', 4],
                ['dev-c', 12],
            ]),
        };

        expect(getOutputRouteDelayMs('a', input)).toBe(8);
        expect(getSendRouteDelayMs('a', 'c', input)).toBe(0);
    });

    it('bypasses route delay when bypass option is true (input monitoring or native-carried)', () => {
        const input: LatencyCompensationInput = {
            tracks: [
                makeTrack({ id: 'right', outputId: 'hw_out', sends: [{ busId: 'fx-bus' }] }),
                makeTrack({ id: 'fx-bus', outputId: 'hw_out', devices: [makeDevice('bus-comp')] }),
            ],
            routes: [],
            deviceLatencyMs: new Map([['bus-comp', 6]]),
        };

        expect(getOutputRouteDelaySeconds('right', 48_000, { input, bypass: true })).toBe(0);
        expect(getSendRouteDelaySeconds('right', 'fx-bus', 48_000, { input, bypass: true })).toBe(0);
        expect(getStripRouteDelays('right', 48_000, { input, bypass: true })).toEqual({
            outputDelaySeconds: 0,
            sendDelaySecondsByBusId: new Map(),
        });
    });

    it('rounds delays to whole frames at both 44.1 kHz and 48 kHz', () => {
        expect(roundRouteDelayToWholeFrames(6, 48_000)).toEqual({ frames: 288, seconds: 288 / 48_000 });
        expect(roundRouteDelayToWholeFrames(6, 44_100)).toEqual({ frames: 265, seconds: 265 / 44_100 });
        expect(roundRouteDelayToWholeFrames(0, 48_000)).toEqual({ frames: 0, seconds: 0 });
        expect(roundRouteDelayToWholeFrames(-5, 48_000)).toEqual({ frames: 0, seconds: 0 });
        expect(roundRouteDelayToWholeFrames(Number.NaN, 48_000)).toEqual({ frames: 0, seconds: 0 });
        expect(roundRouteDelayToWholeFrames(6, 0)).toEqual({ frames: 0, seconds: 0 });
    });

    it('returns zero for an unknown send bus id on a track', () => {
        const input: LatencyCompensationInput = {
            tracks: [
                makeTrack({ id: 'right', outputId: 'hw_out', sends: [{ busId: 'fx-bus' }] }),
                makeTrack({ id: 'fx-bus', outputId: 'hw_out', devices: [makeDevice('bus-comp')] }),
            ],
            routes: [],
            deviceLatencyMs: new Map([['bus-comp', 6]]),
        };

        expect(getSendRouteDelayMs('right', 'missing-bus', input)).toBe(0);
    });
});
