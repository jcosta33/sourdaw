import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { type Track } from '#/modules/Arrangement/stores';
import {
    clampDeviceParameterValue,
    createTrack,
    isDeviceParameterAutomatable,
    quantiseDeviceParameterValue,
} from '#/modules/Arrangement/useCases';
import { getCrumbsEngineParameterName } from '#/modules/Crumbs/useCases';

import { setAudioDeviceRuntimeSink } from '../../../engine/audioDeviceRuntimeSink';
import { nativeBuiltinAutomation } from '../nativeBuiltinAutomation';

registerDeviceEnginePorts();

function makeDutchOvenTrack(parameterValues: Record<string, number>): Track {
    return {
        ...createTrack({ id: 'space-bus', name: 'Space Bus', kind: 'bus' }),
        devices: [
            {
                id: 'dutch-oven-1',
                name: 'Proof Chamber',
                type: 'dutch-oven',
                bypassed: false,
                parameterValues,
            },
        ],
    };
}

function makeCrumbsTrack(parameterValues: Record<string, number>): Track {
    return {
        ...createTrack({ id: 'crumbs-track', name: 'Sampler', kind: 'midi', withoutDefaultDevice: true }),
        devices: [
            {
                id: 'crumbs-1',
                name: 'Crumbs',
                type: 'builtin-crumbs',
                bypassed: false,
                parameterValues,
            },
        ],
    };
}

describe('nativeBuiltinAutomation decay_eq_2 admission', () => {
    const source = {
        isAutomatable: isDeviceParameterAutomatable,
        clampValue: clampDeviceParameterValue,
        quantiseValue: quantiseDeviceParameterValue,
    };

    it('refuses decay_eq_2 when omitted from parameterValues and admits it once initialized', () => {
        const missing = nativeBuiltinAutomation({
            source,
            stripTracks: [makeDutchOvenTrack({ mix: 1 })],
        });
        expect(
            missing.law?.acceptsAutomation({
                deviceId: 'dutch-oven-1',
                deviceType: 'dutch-oven',
                parameterId: 'decay_eq_2',
            })
        ).toBe(false);

        const initialized = nativeBuiltinAutomation({
            source,
            stripTracks: [makeDutchOvenTrack({ mix: 1, decay_eq_2: 1 })],
        });
        expect(
            initialized.law?.acceptsAutomation({
                deviceId: 'dutch-oven-1',
                deviceType: 'dutch-oven',
                parameterId: 'decay_eq_2',
            })
        ).toBe(true);
        const addressed = initialized.addressNatively({
            target: {
                kind: 'device-parameter',
                trackId: 'space-bus',
                deviceId: 'dutch-oven-1',
                parameterId: 'decay_eq_2',
            },
            writes: [],
        });
        expect(addressed.target).toMatchObject({ parameterId: 'decay_eq_2' });
    });
});

describe('nativeBuiltinAutomation builtin-crumbs admission', () => {
    const source = {
        isAutomatable: isDeviceParameterAutomatable,
        clampValue: clampDeviceParameterValue,
        quantiseValue: quantiseDeviceParameterValue,
    };

    beforeEach(() => {
        setAudioDeviceRuntimeSink({
            ...createNoopAudioDeviceRuntimeSink(),
            nativeBuiltinParameterName: ({ deviceType, paramId }) =>
                deviceType === 'builtin-crumbs' ? getCrumbsEngineParameterName({ paramId }) : null,
        });
    });

    afterEach(() => {
        setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    });

    it('admits known Crumbs parameters even when omitted from sparse parameterValues and refuses unknown ones', () => {
        const automation = nativeBuiltinAutomation({
            source,
            stripTracks: [makeCrumbsTrack({})],
        });

        expect(
            automation.law?.acceptsAutomation({
                deviceId: 'crumbs-1',
                deviceType: 'builtin-crumbs',
                parameterId: 'filterCutoff',
            })
        ).toBe(true);
        expect(
            automation.law?.acceptsAutomation({
                deviceId: 'crumbs-1',
                deviceType: 'builtin-crumbs',
                parameterId: 'masterGain',
            })
        ).toBe(true);
        expect(
            automation.law?.acceptsAutomation({
                deviceId: 'crumbs-1',
                deviceType: 'builtin-crumbs',
                parameterId: 'filterType',
            })
        ).toBe(false);
        expect(
            automation.law?.acceptsAutomation({
                deviceId: 'crumbs-1',
                deviceType: 'builtin-crumbs',
                parameterId: 'bogus',
            })
        ).toBe(false);

        const addressed = automation.addressNatively({
            target: {
                kind: 'device-parameter',
                trackId: 'crumbs-track',
                deviceId: 'crumbs-1',
                parameterId: 'filterCutoff',
            },
            writes: [],
        });
        expect(addressed.target).toMatchObject({ parameterId: 'filterCutoff' });
    });
});
