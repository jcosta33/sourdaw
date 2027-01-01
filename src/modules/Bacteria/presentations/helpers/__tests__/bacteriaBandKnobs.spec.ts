import { describe, expect, it } from 'vitest';

import { getPluginById } from '#/modules/Arrangement/useCases';

import { type BacteriaBand, DEFAULT_BAND } from '../../../models/BacteriaPatch';
import { type BacteriaBandSwitchKey } from '../../../useCases/bacteriaParamBridge/chooseBacteriaValueWithAudio';
import { encodePatchValue } from '../../../useCases/bacteriaParamBridge/helpers';
import { BACTERIA_BAND_KNOBS, type BacteriaBandKnobKey, getBacteriaBandKnobReason } from '../bacteriaBandKnobs';

const SWITCHES = {
    distortionEnabled: DEFAULT_BAND.distortionEnabled,
    filterEnabled: DEFAULT_BAND.filterEnabled,
    chorusEnabled: DEFAULT_BAND.chorusEnabled,
    phaserEnabled: DEFAULT_BAND.phaserEnabled,
    granularEnabled: DEFAULT_BAND.granularEnabled,
    spectralEnabled: DEFAULT_BAND.spectralEnabled,
    freqShiftEnabled: DEFAULT_BAND.freqShiftEnabled,
    lofiEnabled: DEFAULT_BAND.lofiEnabled,
    convolutionEnabled: DEFAULT_BAND.convolutionEnabled,
    grainFreeze: DEFAULT_BAND.grainFreeze,
    spectralFreeze: DEFAULT_BAND.spectralFreeze,
} satisfies Record<BacteriaBandSwitchKey, boolean>;

const STRIP_AND_ROUTING = {
    solo: DEFAULT_BAND.solo,
    mute: DEFAULT_BAND.mute,
    gain: DEFAULT_BAND.gain,
    routingMode: DEFAULT_BAND.routingMode,
};

const TYPES = {
    distortionMode: DEFAULT_BAND.distortionMode,
    filterMode: DEFAULT_BAND.filterMode,
    convolutionIr: DEFAULT_BAND.convolutionIr,
};

const DRIVE_CURVE = {
    driveCurveDrawn: DEFAULT_BAND.driveCurveDrawn,
    driveCurveX1: DEFAULT_BAND.driveCurveX1,
    driveCurveY1: DEFAULT_BAND.driveCurveY1,
    driveCurveX2: DEFAULT_BAND.driveCurveX2,
    driveCurveY2: DEFAULT_BAND.driveCurveY2,
};

describe('Bacteria band defaults', () => {
    it('records, for every value the panel and the drive curve write to each band, what that band starts with', () => {
        const written: [string, unknown][] = [
            ...Object.entries(BACTERIA_BAND_KNOBS).map(([key, knob]): [string, unknown] => [key, knob.defaultValue]),
            ...Object.entries(SWITCHES),
            ...Object.entries(TYPES),
            ...Object.entries(STRIP_AND_ROUTING),
            ...Object.entries(DRIVE_CURVE),
        ];
        const expected: Record<string, number | null> = { bypass: 0 };
        for (let band = 0; band < 6; band++) {
            for (const [key, value] of written) {
                expected[`band${band}_${key}`] = encodePatchValue(key, value);
            }
        }

        expect(getPluginById('bacteria')?.undeclaredParameterDefaults).toEqual(expected);
    });
});

type ReasonCase = [string, BacteriaBandKnobKey, Partial<BacteriaBand>, string | null];

const BITCRUSH = { distortionMode: 'bitcrush' } as const;
const BITCRUSH_ON = { distortionEnabled: true, distortionMode: 'bitcrush' } as const;
const NO_ENVELOPE = { filterMode: 'lowpass', filterEnvAmount: 0 } as const;

describe('getBacteriaBandKnobReason', () => {
    it.each<ReasonCase>([
        ['filter', 'filterEnvAmount', { filterMode: 'comb' }, 'Not used by Comb'],
        ['filter', 'filterEnvAttack', { filterMode: 'comb' }, 'Not used by Comb'],
        ['filter', 'filterEnvRelease', { filterMode: 'comb' }, 'Not used by Comb'],
        ['filter', 'filterCutoff', { filterMode: 'comb' }, null],
        ['filter', 'filterResonance', { filterMode: 'comb' }, null],
        ['filter', 'filterEnvAmount', NO_ENVELOPE, null],
        ['filter', 'filterEnvAttack', NO_ENVELOPE, null],
        ['filter', 'filterEnvRelease', NO_ENVELOPE, null],
        ['spectral', 'spectralBlur', { spectralMix: 0 }, null],
        ['freqShift', 'freqShiftMix', { freqShiftHz: 0 }, null],
        ['spectral', 'spectralBlur', { spectralFreeze: true }, 'Needs Freeze off'],
        ['spectral', 'spectralMix', { spectralFreeze: true }, null],
        ['spectral', 'spectralBlur', {}, null],
        ['convolution', 'convolutionMix', {}, 'Needs a body'],
        ['convolution', 'convolutionSeparation', {}, 'Needs a body'],
        ['convolution', 'convolutionMix', { convolutionIr: 'wood' }, null],
        ['distortion', 'bitDepth', BITCRUSH, null],
        ['distortion', 'bitDepth', { lofiEnabled: true, lofiAmount: 1 }, null],
        ['distortion', 'bitDepth', { lofiEnabled: false, lofiAmount: 1 }, 'Used by Bitcrush'],
        ['distortion', 'bitDepth', { lofiEnabled: true, codecArtifact: 0.3 }, 'Used by Bitcrush'],
        ['distortion', 'sampleRateReduce', { lofiEnabled: true, codecArtifact: 0.3 }, null],
        ['distortion', 'sampleRateReduce', { lofiEnabled: false, codecArtifact: 0.3 }, 'Used by Bitcrush'],
        ['distortion', 'sampleRateReduce', { lofiEnabled: true }, 'Used by Bitcrush'],
        ['lofi', 'bitDepth', BITCRUSH_ON, null],
        ['lofi', 'sampleRateReduce', BITCRUSH_ON, null],
        ['lofi', 'bitDepth', BITCRUSH, 'Needs some Amount'],
        ['lofi', 'sampleRateReduce', BITCRUSH, 'Needs some Amount or Codec'],
        ['lofi', 'bitDepth', { lofiAmount: 1 }, null],
        ['lofi', 'sampleRateReduce', { codecArtifact: 0.01 }, null],
    ])('for %s %s with %o answers %s', (moduleId, key, band, reason) => {
        expect(getBacteriaBandKnobReason(moduleId, key, { ...DEFAULT_BAND, ...band })).toBe(reason);
    });
});
