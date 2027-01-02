import { describe, expect, it } from 'vitest';

import {
    SPECTRUM_FFT_SIZE,
    SPECTRUM_PLOT_HEIGHT,
    buildSpectrumRowBinMap,
    computeScrollColumns,
    interpolateSpectrumColor,
    sampleSpectrumColumnDb,
} from '../grandBouleSpectrumModel';

describe('grandBouleSpectrumModel', () => {
    it('maps 528 pitch rows (A0..C8) to monotonically increasing FFT bin positions', () => {
        const map = buildSpectrumRowBinMap(SPECTRUM_FFT_SIZE, 48_000);
        expect(map).toHaveLength(SPECTRUM_PLOT_HEIGHT);
        expect(map[0]).toBeCloseTo(((27.5 * 2 ** ((0.5 / 6 - 0.5) / 12)) / 48_000) * SPECTRUM_FFT_SIZE, 3);
        expect(map[SPECTRUM_PLOT_HEIGHT - 1]).toBeGreaterThan(1400);

        for (let row = 1; row < map.length; row += 1) {
            expect(map[row]).toBeGreaterThan(map[row - 1] ?? 0);
        }
    });

    it('interpolates low-frequency rows and takes the loudest bin across wide high-frequency rows', () => {
        const binMap = buildSpectrumRowBinMap(SPECTRUM_FFT_SIZE, 48_000);
        const dbBins = new Float32Array(SPECTRUM_FFT_SIZE / 2).fill(-100);
        const out = new Float32Array(SPECTRUM_PLOT_HEIGHT);

        // Low-frequency row 0 (~bin 9.1): linear interpolation between bin 9 and 10
        dbBins[9] = -60;
        dbBins[10] = -40;
        // High-frequency row near C8 covers multiple bins: spike an interior bin
        const highRow = 520;
        const loHigh = Math.floor(binMap[highRow] ?? 0);
        dbBins[loHigh + 1] = -32;

        sampleSpectrumColumnDb(dbBins, binMap, out);

        const atZero = binMap[0] ?? 0;
        const fracZero = atZero - Math.floor(atZero);
        expect(out[0]).toBeCloseTo(-60 * (1 - fracZero) + -40 * fracZero, 4);
        expect(out[highRow]).toBe(-32);
    });

    it('handles -Infinity bins safely without producing NaN', () => {
        const binMap = buildSpectrumRowBinMap(SPECTRUM_FFT_SIZE, 48_000);
        const dbBins = new Float32Array(SPECTRUM_FFT_SIZE / 2).fill(-Infinity);
        const out = new Float32Array(SPECTRUM_PLOT_HEIGHT);

        sampleSpectrumColumnDb(dbBins, binMap, out);
        expect(Number.isFinite(out[0])).toBe(true);
        expect(out[0]).toBeLessThanOrEqual(-100);
    });

    it('interpolates across 4 palette stops and clamps outside [0, 1]', () => {
        const stops = [
            [0, 0, 0],
            [90, 90, 90],
            [180, 180, 180],
            [255, 255, 255],
        ] as const;

        expect(interpolateSpectrumColor(stops, -0.5)).toEqual([0, 0, 0]);
        expect(interpolateSpectrumColor(stops, 0)).toEqual([0, 0, 0]);
        expect(interpolateSpectrumColor(stops, 1 / 3)).toEqual([90, 90, 90]);
        expect(interpolateSpectrumColor(stops, 2 / 3)).toEqual([180, 180, 180]);
        expect(interpolateSpectrumColor(stops, 1.5)).toEqual([255, 255, 255]);
    });

    it('computes scroll columns at 30 px/s', () => {
        expect(computeScrollColumns(1000)).toBe(30);
        expect(computeScrollColumns(500)).toBe(15);
        expect(computeScrollColumns(0)).toBe(0);
        expect(computeScrollColumns(-10)).toBe(0);
        expect(computeScrollColumns(Number.NaN)).toBe(0);
    });
});
