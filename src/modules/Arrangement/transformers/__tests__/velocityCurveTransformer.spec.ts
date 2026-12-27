import { describe, it, expect } from 'vitest';

import { applyVelocityCurve, type VelocityCurve } from '../velocityCurveTransformer';

describe('applyVelocityCurve', () => {
    it('linear returns input unchanged', () => {
        expect(applyVelocityCurve(0.5, 'linear')).toBeCloseTo(0.5);
        expect(applyVelocityCurve(0, 'linear')).toBe(0);
        expect(applyVelocityCurve(1, 'linear')).toBe(1);
    });

    it('exponential squares the value', () => {
        expect(applyVelocityCurve(0.5, 'exponential')).toBeCloseTo(0.25);
        expect(applyVelocityCurve(0.8, 'exponential')).toBeCloseTo(0.64);
    });

    it('logarithmic takes square root', () => {
        expect(applyVelocityCurve(0.25, 'logarithmic')).toBeCloseTo(0.5);
        expect(applyVelocityCurve(0.81, 'logarithmic')).toBeCloseTo(0.9);
    });

    it('s-curve produces smooth S shape', () => {
        const at_25 = applyVelocityCurve(0.25, 's-curve');
        const at_50 = applyVelocityCurve(0.5, 's-curve');
        const at_75 = applyVelocityCurve(0.75, 's-curve');
        expect(at_25).toBeLessThan(at_50);
        expect(at_50).toBeLessThan(at_75);
        expect(at_50).toBeCloseTo(0.5);
    });

    it('compress narrows to 0.3-0.7 range', () => {
        expect(applyVelocityCurve(0, 'compress')).toBeCloseTo(0.3);
        expect(applyVelocityCurve(1, 'compress')).toBeCloseTo(0.7);
        expect(applyVelocityCurve(0.5, 'compress')).toBeCloseTo(0.5);
    });

    it('expand widens dynamic range continuously and symmetrically around 0.5', () => {
        expect(applyVelocityCurve(0, 'expand')).toBeCloseTo(0);
        expect(applyVelocityCurve(0.5, 'expand')).toBeCloseTo(0.5);
        expect(applyVelocityCurve(1, 'expand')).toBeCloseTo(1);

        const at25 = applyVelocityCurve(0.25, 'expand');
        const at75 = applyVelocityCurve(0.75, 'expand');
        expect(at25).toBeLessThan(0.25);
        expect(at25).toBeCloseTo(0.5 - Math.sqrt(0.5) * 0.5);
        expect(at75).toBeGreaterThan(0.75);
        expect(at75).toBeCloseTo(0.5 + Math.sqrt(0.5) * 0.5);

        expect(Math.abs(applyVelocityCurve(0.499, 'expand') - 0.5)).toBeLessThan(0.05);
        expect(Math.abs(applyVelocityCurve(0.501, 'expand') - 0.5)).toBeLessThan(0.05);

        for (let i = 0; i <= 100; i++) {
            const value = applyVelocityCurve(i / 100, 'expand');
            const mirrored = applyVelocityCurve((100 - i) / 100, 'expand');
            expect(value + mirrored).toBeCloseTo(1);
        }

        for (let i = 0; i < 100; i++) {
            expect(applyVelocityCurve(i / 100, 'expand')).toBeLessThan(applyVelocityCurve((i + 1) / 100, 'expand'));
        }
    });

    it('all curves produce output for 0-1 input', () => {
        const curves: VelocityCurve[] = ['linear', 'exponential', 'logarithmic', 's-curve', 'compress', 'expand'];
        for (const curve of curves) {
            for (let i = 0; i <= 100; i++) {
                const result = applyVelocityCurve(i / 100, curve);
                expect(result).toBeGreaterThanOrEqual(0);
                expect(result).toBeLessThanOrEqual(1);
            }
        }
    });

    it('throws on an unknown curve name', () => {
        expect(() => applyVelocityCurve(0.5, 'glitch' as VelocityCurve)).toThrow('Unknown velocity curve: glitch');
    });
});
