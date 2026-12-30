import { describe, expect, it } from 'vitest';

import { FERMENTER_PARAMS } from '../../../models/FermenterParams';
import { formatMacroAmount, formatMacroDepth, formatMacroValue, parseMacroValue } from '../macroTargetValue';

const EDITABLE_PARAMS = FERMENTER_PARAMS.filter((param) => !param.step);

describe('the amount a macro moves its target by', () => {
    it.each([
        ['warpAmount', 0.34, '+34%'],
        ['unisonSpread', -0.4, '−40%'],
        ['unisonDetune', 22, '+22 ct'],
        ['lfoRate', 0.4, '+0.4 Hz'],
        ['filterCutoff', -2500, '−2.5 kHz'],
        ['distDrive', 4, '+4.0'],
        ['compThreshold', -12, '−12 dB'],
        ['ampAttack', 0.006, '+0.006 s'],
        ['warpAmount', 0, '0%'],
        ['stereoWidth', 0.7, '+70%'],
        ['oscLevel', 0.5, '+50%'],
        ['pulseWidth', 0.25, '+25%'],
        ['noiseLevel', -0.22, '−22%'],
        ['grainSpray', 0.5, '+50%'],
        ['fmFeedback', 0.3, '+30%'],
        ['grainPosition', -0.25, '−25%'],
        ['grainPanSpread', 0.4, '+40%'],
        ['additiveInharm', 0.04, '+4%'],
        ['grainDensity', 20, '+20 /s'],
        ['warpAmount', 0.046, '+5%'],
        ['warpAmount', 0.004, '+0.4%'],
        ['unisonDetune', 22.6, '+23 ct'],
        ['distDrive', 4.06, '+4.1'],
        ['filterCutoff', 999, '+999 Hz'],
        ['filterCutoff', 1000, '+1 kHz'],
        ['filterCutoff', 5960, '+6 kHz'],
    ])('reads %s %d as %s', (paramId, depth, text) => {
        expect(formatMacroAmount(paramId, depth)).toBe(text);
    });

    it('reads as percent exactly the parameters marked for it', () => {
        const percent = FERMENTER_PARAMS.filter((param) => param.shownAs === 'percent').map((param) => param.id);

        expect(percent.sort()).toEqual(
            [
                'additiveInharm',
                'additiveOdd',
                'ampSustain',
                'audioModDepth',
                'chaosAmount',
                'chorusDepth',
                'chorusMix',
                'compMix',
                'delayFeedback',
                'delayMix',
                'distMix',
                'distTone',
                'filterEnvAmount',
                'filterKeytrack',
                'filterSustain',
                'fmFeedback',
                'fmLevel1',
                'fmLevel2',
                'fmLevel3',
                'fmLevel4',
                'grainPanSpread',
                'grainPosition',
                'grainSpray',
                'ksBrightness',
                'ksDamping',
                'layerLevel',
                'lfoFilterAmount',
                'lfoPitchAmount',
                'masterGain',
                'msegToFilter',
                'noiseLevel',
                'oscDrift',
                'oscLevel',
                'phaserDepth',
                'phaserMix',
                'pulseWidth',
                'reverbDecay',
                'reverbMix',
                'samplerEnd',
                'samplerStart',
                'seqToPitch',
                'stereoWidth',
                'unisonSpread',
                'warpAmount',
            ].sort()
        );
    });
});

describe('the field values', () => {
    it('shows the depth signed and with its unit, and the others bare in the same unit', () => {
        expect(formatMacroDepth('warpAmount', 0.275)).toBe('+27.5%');
        expect(formatMacroDepth('filterCutoff', 5910)).toBe('+5910 Hz');
        expect(formatMacroValue('warpAmount', 0.42)).toBe('42');
        expect(formatMacroValue('filterCutoff', 6090)).toBe('6090');
        expect(formatMacroValue('compThreshold', -32)).toBe('−32');
    });

    it.each([
        ['warpAmount', '42', 0.42],
        ['warpAmount', '+34%', 0.34],
        ['warpAmount', '−34 %', -0.34],
        ['filterCutoff', '+6 kHz', 6000],
        ['filterCutoff', '800', 800],
        ['filterCutoff', '2 khz', 2000],
        ['unisonDetune', ' 7 CT ', 7],
        ['unisonDetune', '-22 ct', -22],
        ['distDrive', '4,5', 4.5],
    ])('reads %s "%s" back as %d', (paramId, text, raw) => {
        expect(parseMacroValue(paramId, text)).toBe(raw);
    });

    it.each(['', '  ', 'abc', '+', '12 st', '1e999'])('reads "%s" as no value', (text) => {
        expect(parseMacroValue('unisonDetune', text)).toBeNull();
    });

    it.each([
        ['filterCutoff', '12,000', 12000],
        ['filterCutoff', '12,000 Hz', 12000],
        ['filterCutoff', '+1,200', 1200],
        ['filterCutoff', '−2,500 Hz', -2500],
        ['filterCutoff', '1,000,000', 1000000],
        ['filterCutoff', '0,125', 0.125],
        ['filterCutoff', '-0,125', -0.125],
        ['filterCutoff', '2,5', 2.5],
        ['filterCutoff', '12,50', 12.5],
        ['filterCutoff', '1234,567', 1234.567],
        ['filterCutoff', '2,500 kHz', 2500],
        ['unisonDetune', '12,000', 12],
        ['distDrive', '1,500', 1.5],
    ])('reads the comma of %s "%s" to make %d', (paramId, text, raw) => {
        expect(parseMacroValue(paramId, text)).toBe(raw);
    });

    it.each(['1.000,5', '1,000.5', '1,00,000', '12,000,5'])('refuses the mixed form "%s" in Hz', (text) => {
        expect(parseMacroValue('filterCutoff', text)).toBeNull();
    });

    it('returns every editable parameter’s bounds, default and odd values without drift', () => {
        for (const param of EDITABLE_PARAMS) {
            const span = param.max - param.min;
            for (const raw of [param.min, param.max, param.default, span / 2, -span / 2, param.min + span * 0.275]) {
                const fromPlain = parseMacroValue(param.id, formatMacroValue(param.id, raw));
                const fromDepth = parseMacroValue(param.id, formatMacroDepth(param.id, raw));
                expect(fromPlain, `${param.id} ${raw}`).toBeCloseTo(raw, 9);
                expect(fromDepth, `${param.id} ${raw}`).toBeCloseTo(raw, 9);
            }
        }
    });
});
