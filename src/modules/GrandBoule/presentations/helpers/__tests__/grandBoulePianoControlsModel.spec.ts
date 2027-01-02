import { describe, expect, it } from 'vitest';

import {
    TUNING_SVG_HEIGHT,
    TUNING_SVG_WIDTH,
    TUNING_ZERO_Y,
    buildTuningCurveGeometry,
    formatDamperLiftReadout,
    formatLayerBalance,
    formatMorphMixReadout,
    formatRadiationHighBandDb,
    formatTemperamentRange,
    formatVelocityCurveLabel,
    radiationHighBandGain,
    tuningKeyX,
} from '../grandBoulePianoControlsModel';

describe('grandBoulePianoControlsModel', () => {
    it('builds 88-key tuning curve geometry with A4 anchor and dynamic step scaling', () => {
        expect(TUNING_SVG_WIDTH).toBe(240);
        expect(TUNING_SVG_HEIGHT).toBe(114);
        expect(TUNING_ZERO_Y).toBe(65);
        expect(tuningKeyX(49)).toBe(142);

        const defaultCurve = buildTuningCurveGeometry({ stretchAmount: 1, temperament: 3 });
        expect(defaultCurve.dots).toHaveLength(88);
        expect(defaultCurve.a4X).toBe(142);
        expect(defaultCurve.axisPath).toBe('M34 65H232');
        expect(defaultCurve.yLabels.map((label) => label.text)).toEqual(['+40', '+20', '0 ct']);
        expect(defaultCurve.gridPath).toBe('M34 19H232M34 42H232');
        expect(defaultCurve.stemsPath.match(/M/gu)).toHaveLength(88);
        expect(defaultCurve.stretchLinePath.startsWith('M34.00 ')).toBe(true);

        const stretchedCurve = buildTuningCurveGeometry({ stretchAmount: 2, temperament: 3 });
        expect(stretchedCurve.yLabels.map((label) => label.text)).toEqual(['+80', '+40', '0 ct']);

        const unstretchedMeantone = buildTuningCurveGeometry({ stretchAmount: 0, temperament: 5 });
        expect(unstretchedMeantone.yLabels.map((label) => label.text)).toEqual(['+40', '+20', '0 ct']);

        const meantoneCurve = buildTuningCurveGeometry({ stretchAmount: 0.75, temperament: 5 });
        expect(meantoneCurve.yLabels.map((label) => label.text)).toEqual(['+80', '+40', '0 ct']);
    });

    it('formats temperament cent range and equal-temperament fallback', () => {
        expect(formatTemperamentRange(0)).toBe('No offsets');
        expect(formatTemperamentRange(3)).toBe('\u22123.9 to +7.8 ct');
        expect(formatTemperamentRange(5)).toBe('\u221217.1 to +20.5 ct');
    });

    it('matches radiation high-band gain and dB readout for lid and microphone positions', () => {
        expect(radiationHighBandGain(1, 1)).toBeCloseTo(1, 6);
        expect(radiationHighBandGain(0.8, 1)).toBeCloseTo(0.86, 6);
        expect(radiationHighBandGain(0.8, 2)).toBeCloseTo(0.86 * 0.64, 6);
        expect(radiationHighBandGain(-0.5, 0)).toBeCloseTo(0.3, 6);
        expect(radiationHighBandGain(1.5, 0)).toBeCloseTo(1, 6);

        expect(formatRadiationHighBandDb(1, 1)).toBe('0.0 dB');
        expect(formatRadiationHighBandDb(0.8, 1)).toBe('\u22121.3 dB');
        expect(formatRadiationHighBandDb(0.8, 2)).toBe('\u22125.2 dB');
    });

    it('formats layer balance, velocity curve label, morph mix, and damper lift readouts', () => {
        expect(formatLayerBalance(-0.5)).toBe('A 50%');
        expect(formatLayerBalance(-0.05)).toBe('Center');
        expect(formatLayerBalance(0)).toBe('Center');
        expect(formatLayerBalance(0.05)).toBe('Center');
        expect(formatLayerBalance(0.42)).toBe('B 42%');

        expect(formatVelocityCurveLabel(0.75)).toBe('Soft');
        expect(formatVelocityCurveLabel(0.95)).toBe('Linear');
        expect(formatVelocityCurveLabel(1.05)).toBe('Linear');
        expect(formatVelocityCurveLabel(1.4)).toBe('Hard');

        expect(formatMorphMixReadout({ enabled: false, morphPosition: 0.7, layerBalance: 0.5 })).toBe('100%, 0%');
        expect(formatMorphMixReadout({ enabled: true, morphPosition: 0.3, layerBalance: 0 })).toBe('70%, 30%');
        expect(formatMorphMixReadout({ enabled: true, morphPosition: 0.5, layerBalance: 0.5 })).toBe('25%, 75%');
        expect(formatMorphMixReadout({ enabled: true, morphPosition: 0.5, layerBalance: -0.5 })).toBe('75%, 25%');

        expect(formatDamperLiftReadout(0, 0.15)).toBe('0% lifted');
        expect(formatDamperLiftReadout(0.76, 0.15)).toBe('95% lifted');
        expect(formatDamperLiftReadout(1, 0.15)).toBe('100% lifted');
    });
});
