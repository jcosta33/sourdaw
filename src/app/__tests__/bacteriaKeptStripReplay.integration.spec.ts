/**
 * A live engine outlives a project change that does not rebuild its device, so
 * a replay has to reach it with the value of everything the project no longer
 * stores.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, projectTrackToLiveStrip } from '#/modules/Arrangement/useCases';

import { registerDeviceEnginePorts } from '../registerDeviceEnginePorts';

const mocks = vi.hoisted(() => ({
    updateDeviceParam: vi.fn<(trackId: string, deviceId: string, parameterId: string, value: number) => void>(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: mocks.updateDeviceParam,
    updateDeviceBypass: vi.fn(),
}));

function replayStoredParameters(parameterValues: Record<string, number>): Record<string, number> {
    const track = createTrack({ id: 'audio-1', name: 'Audio', kind: 'audio' });
    track.devices = [{ id: 'bacteria-1', name: 'Bacteria', type: 'bacteria', bypassed: false, parameterValues }];
    trackStore.set({ tracks: [track], selectedTrackId: null });
    mocks.updateDeviceParam.mockClear();

    projectTrackToLiveStrip({ mode: 'device-controls', trackId: 'audio-1', deviceId: 'bacteria-1' });

    return Object.fromEntries(
        mocks.updateDeviceParam.mock.calls.map(([, , parameterId, value]) => [parameterId, value])
    );
}

describe('replaying a Bacteria device onto a kept strip', () => {
    beforeAll(() => {
        registerDeviceEnginePorts();
    });

    beforeEach(() => {
        trackStore.set({ tracks: [], selectedTrackId: null });
    });

    it("sends the undrawn numbers once the curve's keys are gone", () => {
        const drawn = replayStoredParameters({
            band0_driveCurveDrawn: 1,
            band0_driveCurveX1: -0.5,
            band0_driveCurveY1: 0.8,
            band0_driveCurveX2: 0.2,
            band0_driveCurveY2: -0.4,
            band1_convolutionIr: 2,
        });
        const undrawn = replayStoredParameters({});

        expect(drawn).toMatchObject({
            band0_driveCurveDrawn: 1,
            band0_driveCurveX1: -0.5,
            band0_driveCurveY1: 0.8,
            band0_driveCurveX2: 0.2,
            band0_driveCurveY2: -0.4,
            band1_convolutionIr: 2,
        });
        expect(undrawn).toMatchObject({
            band0_driveCurveDrawn: 0,
            band0_driveCurveX1: 0.21,
            band0_driveCurveY1: -1,
            band0_driveCurveX2: -0.21,
            band0_driveCurveY2: 1,
            band1_convolutionIr: -1,
        });
    });

    it('plays a song saved without a curve as undrawn, and leaves its saved values alone', () => {
        const replayed = replayStoredParameters({ band0_distortionMode: 8 });

        expect(replayed).toMatchObject({ band0_distortionMode: 8, band0_driveCurveDrawn: 0 });
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual({ band0_distortionMode: 8 });
    });

    it('sends solo, mute and gain at rest once the project no longer holds them', () => {
        const chosen = replayStoredParameters({ band0_solo: 1, band1_mute: 1, band2_gain: -6 });
        const gone = replayStoredParameters({});

        expect(chosen).toMatchObject({ band0_solo: 1, band1_mute: 1, band2_gain: -6 });
        expect(gone).toMatchObject({ band0_solo: 0, band1_mute: 0, band2_gain: 0 });
    });

    it('leaves solo, mute and gain to a stored unprefixed value', () => {
        const replayed = replayStoredParameters({ solo: 1, mute: 1, gain: -6 });

        expect(replayed).toMatchObject({ solo: 1, mute: 1, gain: -6 });
        expect(Object.keys(replayed).filter((parameterId) => /^band\d_(solo|mute|gain)$/.test(parameterId))).toEqual(
            []
        );
    });

    it('leaves every band to a stored unprefixed value', () => {
        const replayed = replayStoredParameters({ convolutionIr: 2 });

        expect(replayed.convolutionIr).toBe(2);
        expect(Object.keys(replayed).filter((parameterId) => parameterId.endsWith('_convolutionIr'))).toEqual([]);
    });

    it('keeps an unprefixed value for the bands that store none of their own', () => {
        const replayed = replayStoredParameters({ convolutionIr: 2, band0_convolutionIr: 1 });

        expect(replayed).toMatchObject({
            band0_convolutionIr: 1,
            band1_convolutionIr: 2,
            band5_convolutionIr: 2,
        });
    });
});
