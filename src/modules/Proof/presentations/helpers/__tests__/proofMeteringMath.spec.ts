import { describe, expect, it } from 'vitest';

import {
    METERING_CORR_HEIGHT,
    METERING_GAIN_HEIGHT,
    METERING_GAIN_HEIGHT_ALERT,
    METERING_LOUDNESS_HEIGHT,
    METERING_LOUDNESS_HEIGHT_ALERT,
    METERING_MAIN_WIDTH,
    METERING_SIDE_WIDTH,
    METERING_TONAL_HEIGHT,
    buildCorrelationGaugeData,
    buildGainBarsData,
    buildMeteringLoudnessData,
    buildTonalBalanceData,
    computeEnergyMeanLufs,
    evaluateTonalTargetDb,
    formatGainApplied,
} from '../proofMeteringMath';

describe('proofMeteringMath', () => {
    it('computes energy-domain LUFS mean rather than arithmetic dB mean', () => {
        expect(computeEnergyMeanLufs([])).toBe(-100);
        expect(computeEnergyMeanLufs([-14, -14, -14])).toBeCloseTo(-14, 10);
        const expected = 10 * Math.log10((10 ** -1 + 10 ** -2) / 2);
        expect(computeEnergyMeanLufs([-10, -20])).toBeCloseTo(expected, 10);
    });

    it('right-aligns partial history, builds 64-bin histogram, range bracket, and target labels', () => {
        const partial = Array.from({ length: 20 }, (_, i) => -16 + (i % 5));
        const partialData = buildMeteringLoudnessData({
            samples: partial,
            target: 'custom',
            targetLufs: -18,
            integratedLufs: -100,
            height: METERING_LOUDNESS_HEIGHT,
        });

        expect(partialData.targetLabel).toBe('Custom −18');
        expect(partialData.hasIntegrated).toBe(false);
        expect(partialData.hasRange).toBe(true);
        // Right-aligned: first sample lands at slot 280 of 299 (well past plotLeft=40).
        expect(partialData.momentaryLinePath).toMatch(/^M7\d\d\./);

        const singleData = buildMeteringLoudnessData({
            samples: [-15],
            target: 'club',
            targetLufs: -6,
            integratedLufs: -13.2,
            height: METERING_LOUDNESS_HEIGHT_ALERT,
        });
        expect(singleData.hasRange).toBe(false);
        expect(singleData.hasIntegrated).toBe(true);
        expect(singleData.targetLabel).toBe('Club / DJ −6');
        expect(singleData.targetLabelY).toBeGreaterThan(singleData.targetY);

        const full = Array.from({ length: 300 }, (_, i) => (i % 2 === 0 ? -12 : -18));
        const fullData = buildMeteringLoudnessData({
            samples: full,
            target: 'streaming',
            targetLufs: -14,
            integratedLufs: -13.2,
            height: METERING_LOUDNESS_HEIGHT,
        });
        expect(fullData.histogramBars.some((bar) => bar.aboveTarget)).toBe(true);
        expect(fullData.histogramBars.some((bar) => !bar.aboveTarget)).toBe(true);
        expect(fullData.rangeTopY).toBeLessThanOrEqual(fullData.rangeBottomY);
    });

    it('bends both the Club tonal target curve and ±3 dB band together using EDM adjustments', () => {
        expect(evaluateTonalTargetDb(1000, 'streaming')).toBeCloseTo(-20, 6);
        expect(evaluateTonalTargetDb(3000, 'streaming')).toBeCloseTo(-18, 6);
        expect(evaluateTonalTargetDb(3000, 'club')).toBeCloseTo(-16, 6);
        expect(evaluateTonalTargetDb(50, 'club')).toBeGreaterThan(evaluateTonalTargetDb(50, 'streaming'));

        const clubTonal = buildTonalBalanceData({
            fftData: null,
            sampleRate: 48_000,
            fftSize: 4096,
            target: 'club',
        });
        expect(clubTonal.height).toBe(METERING_TONAL_HEIGHT);
        expect(clubTonal.bars).toEqual([]);
        expect(clubTonal.bandUpperPath.startsWith('M')).toBe(true);
        expect(clubTonal.bandLowerPath.startsWith('M')).toBe(true);

        // Verify FFT bar binning and outside-target detection.
        const fft = new Float32Array(2048).fill(-20);
        // Push 1 kHz bin (~85) far above -20 dB target (+/-3 dB).
        fft[85] = -5;
        const activeTonal = buildTonalBalanceData({
            fftData: fft,
            sampleRate: 48_000,
            fftSize: 4096,
            target: 'streaming',
        });
        expect(activeTonal.bars).toHaveLength(100);
        expect(activeTonal.bars.some((bar) => bar.outsideTarget)).toBe(true);
        expect(activeTonal.bars.some((bar) => !bar.outsideTarget)).toBe(true);
        expect(METERING_MAIN_WIDTH).toBe(880);
    });

    it('formats gain applied and builds gain bars and correlation arc geometry', () => {
        expect(formatGainApplied(-19.4, -12.2)).toBe('+7.2');
        expect(formatGainApplied(-12.5, -14.2)).toBe('−1.7');
        expect(formatGainApplied(-12.5, -12.5)).toBe('0.0');
        expect(formatGainApplied(-100, -12.2)).toBe('—');
        expect(formatGainApplied(-19.4, -100)).toBe('—');

        const gainNormal = buildGainBarsData({
            inputLufs: -19.4,
            outputLufs: -12.2,
            height: METERING_GAIN_HEIGHT,
        });
        expect(gainNormal.width).toBe(METERING_SIDE_WIDTH);
        expect(gainNormal.items[0]?.valueText).toBe('−19.4 LUFS');
        expect(gainNormal.items[1]?.valueText).toBe('−12.2 LUFS');
        expect(gainNormal.items[1]?.barEndX).toBeGreaterThan(gainNormal.items[0]?.barEndX ?? 0);

        const gainAlert = buildGainBarsData({
            inputLufs: -100,
            outputLufs: -12.2,
            height: METERING_GAIN_HEIGHT_ALERT,
        });
        expect(gainAlert.items[0]?.valueText).toBe('−∞ LUFS');
        expect(gainAlert.items[0]?.barEndX).toBe(14);

        const gauge = buildCorrelationGaugeData(0.86);
        expect(gauge.width).toBe(METERING_SIDE_WIDTH);
        expect(gauge.height).toBe(METERING_CORR_HEIGHT);
        expect(gauge.labels.map((l) => l.text)).toEqual(['−1', '−0.5', '0', '+0.5', '+1']);
        expect(gauge.needlePath.startsWith('M')).toBe(true);
    });
});
