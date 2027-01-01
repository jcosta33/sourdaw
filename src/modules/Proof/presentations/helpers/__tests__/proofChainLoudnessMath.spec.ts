import { describe, expect, it } from 'vitest';

import {
    PROOF_LOUDNESS_PLOT_HEIGHT,
    PROOF_LOUDNESS_PLOT_LEFT,
    buildLoudnessBarPaths,
    formatLoudnessRange,
    formatLoudnessValue,
    formatTargetDelta,
    formatTargetLufsValue,
    hasIntegratedReading,
    lufsToPlotY,
} from '../proofChainLoudnessMath';

describe('proofChainLoudnessMath', () => {
    it('maps 0 to -36 LUFS onto the 209px plot height and clamps outside bounds', () => {
        expect(lufsToPlotY(0)).toBe(0);
        expect(lufsToPlotY(-18)).toBeCloseTo(PROOF_LOUDNESS_PLOT_HEIGHT / 2, 10);
        expect(lufsToPlotY(-36)).toBe(PROOF_LOUDNESS_PLOT_HEIGHT);
        expect(lufsToPlotY(-60)).toBe(PROOF_LOUDNESS_PLOT_HEIGHT);
        expect(lufsToPlotY(-100)).toBe(PROOF_LOUDNESS_PLOT_HEIGHT);
        expect(lufsToPlotY(3)).toBe(0);
    });

    it('detects whether integrated loudness has started', () => {
        expect(hasIntegratedReading(-100)).toBe(false);
        expect(hasIntegratedReading(-120)).toBe(false);
        expect(hasIntegratedReading(Number.NEGATIVE_INFINITY)).toBe(false);
        expect(hasIntegratedReading(Number.NaN)).toBe(false);
        expect(hasIntegratedReading(-24.5)).toBe(true);
    });

    it('right-aligns bars when fewer than 300 readings are available', () => {
        const paths = buildLoudnessBarPaths({
            samples: [-18, -16],
            targetLufs: -14,
            plotLeft: PROOF_LOUDNESS_PLOT_LEFT,
            plotWidth: 750,
            capacity: 300,
        });

        expect(paths.body).toContain(`M${32 + 298 * 2.5 + 0.5} `);
        expect(paths.body).toContain(`M${32 + 299 * 2.5 + 0.5} `);
        expect(paths.body).not.toContain('M32.5 ');
        expect(paths.hot).toBe('');
        expect(paths.hotCap).toBe('');
    });

    it('splits readings above target into blue lower body and amber top above the target line', () => {
        const targetLufs = -14;
        const targetY = Math.round(lufsToPlotY(targetLufs)) + 0.5;
        const lineY = targetY - 0.5;
        const paths = buildLoudnessBarPaths({
            samples: [-18, -10],
            targetLufs,
            plotLeft: 32,
            plotWidth: 750,
            capacity: 2,
        });

        const firstX = 32 + 0.5;
        const secondX = 32 + 375 + 0.5;
        expect(paths.body).toContain(`M${firstX} `);
        expect(paths.cap).toContain(`M${firstX} `);
        expect(paths.body).toContain(`M${secondX} ${lineY + 1}h`);
        expect(paths.hot).toContain(`M${secondX} ${Math.round(lufsToPlotY(-10) * 2) / 2}h`);
        expect(paths.hot).toContain(`V${lineY}h-`);
        expect(paths.hotCap).toContain(`M${secondX} `);
        expect(paths.cap).not.toContain(`M${secondX} `);
    });

    it('formats loudness, target LUFS, delta, and LRA values with typographic minus signs', () => {
        expect(formatLoudnessValue(-100)).toBe('−∞');
        expect(formatLoudnessValue(-120)).toBe('−∞');
        expect(formatLoudnessValue(Number.NaN)).toBe('−∞');
        expect(formatLoudnessValue(-0.04)).toBe('0.0');
        expect(formatLoudnessValue(-13.2)).toBe('−13.2');

        expect(formatTargetLufsValue(-14)).toBe('−14');
        expect(formatTargetLufsValue(-18.5)).toBe('−18.5');
        expect(formatTargetLufsValue(-0)).toBe('0');

        expect(formatTargetDelta(-100, -14)).toBe('');
        expect(formatTargetDelta(-13.2, -14)).toBe('0.8 LU above target');
        expect(formatTargetDelta(-14.5, -14)).toBe('0.5 LU below target');

        expect(formatLoudnessRange(5.4)).toBe('5.4');
        expect(formatLoudnessRange(-1)).toBe('0.0');
        expect(formatLoudnessRange(Number.NaN)).toBe('0.0');
    });
});
