import { describe, expect, it } from 'vitest';

import {
    PROOF_EXCITER_HARMONICS,
    PROOF_EXCITER_TAB_HARMONICS,
    blendProofExciterSample,
    computeProofExciterBandHarmonicsDb,
    computeProofExciterHarmonicDb,
    computeProofExciterHarmonics,
    computeProofExciterSineCycle,
    computeProofExciterTransferCurve,
    saturateProofExciterSample,
} from '../proofExciterHarmonicsMath';

describe('proofExciterHarmonicsMath', () => {
    it('matches exciter.rs saturation formulas for Tape, Tube, Transistor, and Warm', () => {
        const tapeDrive = 0.5;
        const tapeAmount = 1 + tapeDrive * 3;
        const tapeBias = 0.15 * tapeDrive;
        const expectedTape = Math.tanh(tapeAmount * (0.4 + tapeBias)) - Math.tanh(tapeAmount * tapeBias);
        expect(saturateProofExciterSample({ satType: 0, sample: 0.4, drive: tapeDrive })).toBeCloseTo(expectedTape, 12);

        const tubeDrive = 0.5;
        const tubeAmount = 1 + tubeDrive * 3;
        const asym = 0.3 * tubeDrive;
        const posDrive = tubeAmount * (1 + asym);
        const negDrive = tubeAmount * (1 - asym * 0.5);
        expect(saturateProofExciterSample({ satType: 1, sample: 0.4, drive: tubeDrive })).toBeCloseTo(
            Math.tanh(posDrive * 0.4) / posDrive,
            12
        );
        expect(saturateProofExciterSample({ satType: 1, sample: -0.4, drive: tubeDrive })).toBeCloseTo(
            Math.tanh(negDrive * -0.4) / negDrive,
            12
        );

        // Transistor matches transistor_clip in exciter.rs: linear below (1 - knee), soft-clipped above.
        expect(saturateProofExciterSample({ satType: 2, sample: 0.5, drive: 0 })).toBeCloseTo(0.5, 12);
        const knee = 0.3;
        const threshold = 1 - knee;
        const kneeRegion = (0.9 - threshold) / (knee + 1e-6);
        const shape = 2 * kneeRegion - kneeRegion * kneeRegion;
        expect(saturateProofExciterSample({ satType: 2, sample: 0.9, drive: 0 })).toBeCloseTo(
            threshold + knee * shape,
            12
        );

        const warmDrive = 0.4;
        const warmAmount = 1 + warmDrive * 3;
        const expectedWarm = Math.tanh(warmAmount * 0.5 * (0.5 + 0.05)) - Math.tanh(warmAmount * 0.5 * 0.05);
        expect(saturateProofExciterSample({ satType: 3, sample: 0.5, drive: warmDrive })).toBeCloseTo(expectedWarm, 12);
    });

    it('produces only odd harmonics for Transistor saturation and none for quiet signals', () => {
        const evenSecond = computeProofExciterHarmonicDb({
            satType: 2,
            drive: 0.8,
            blend: 1,
            harmonic: 2,
        });
        const evenFourth = computeProofExciterHarmonicDb({
            satType: 2,
            drive: 0.8,
            blend: 1,
            harmonic: 4,
        });
        const oddThird = computeProofExciterHarmonicDb({
            satType: 2,
            drive: 0.8,
            blend: 1,
            harmonic: 3,
        });
        const quietThird = computeProofExciterHarmonicDb({
            satType: 2,
            drive: 0.1,
            blend: 1,
            harmonic: 3,
        });

        expect(evenSecond).toBeLessThan(-150);
        expect(evenFourth).toBeLessThan(-150);
        expect(oddThird).toBeGreaterThan(-30);
        expect(quietThird).toBeLessThan(-150);
    });

    it('produces even and odd harmonics for Tape and scales linearly with blend', () => {
        const fullSecond = computeProofExciterHarmonicDb({
            satType: 0,
            drive: 0.4,
            blend: 1,
            harmonic: 2,
        });
        const halfSecond = computeProofExciterHarmonicDb({
            satType: 0,
            drive: 0.4,
            blend: 0.5,
            harmonic: 2,
        });
        const fullThird = computeProofExciterHarmonicDb({
            satType: 0,
            drive: 0.4,
            blend: 1,
            harmonic: 3,
        });

        expect(fullSecond).toBeGreaterThan(-45);
        expect(fullThird).toBeGreaterThan(-45);
        expect(fullSecond - halfSecond).toBeCloseTo(20 * Math.log10(2), 4);
    });

    it('returns enabled bands in low-to-high order with harmonics 2 to 8', () => {
        const active = computeProofExciterHarmonics([
            { type: 0, drive: 0.3, blend: 0.4, enabled: true },
            { type: 0, drive: 0.2, blend: 0.3, enabled: true },
            { type: 0, drive: 0.15, blend: 0.2, enabled: false },
            { type: 3, drive: 0.1, blend: 0.2, enabled: true },
        ]);

        expect(active.map((band) => band.bandName)).toEqual(['Sub', 'Low-Mid', 'High']);
        expect(active.map((band) => band.bandIndex)).toEqual([0, 1, 3]);
        for (const band of active) {
            expect(band.harmonicsDb).toHaveLength(PROOF_EXCITER_HARMONICS.length);
        }
    });

    it('blends dry and saturated samples linearly for transfer curve and sine cycle', () => {
        const sat = saturateProofExciterSample({ satType: 0, sample: 0.5, drive: 0.6 });
        expect(blendProofExciterSample({ satType: 0, sample: 0.5, drive: 0.6, blend: 0 })).toBeCloseTo(0.5, 12);
        expect(blendProofExciterSample({ satType: 0, sample: 0.5, drive: 0.6, blend: 1 })).toBeCloseTo(sat, 12);
        expect(blendProofExciterSample({ satType: 0, sample: 0.5, drive: 0.6, blend: 0.4 })).toBeCloseTo(
            0.6 * 0.5 + 0.4 * sat,
            12
        );

        const curve = computeProofExciterTransferCurve({ satType: 1, drive: 0.5, blend: 0.5 });
        expect(curve).toHaveLength(61);
        expect(curve[0]?.[0]).toBeCloseTo(-1, 12);
        expect(curve[30]?.[0]).toBeCloseTo(0, 12);
        expect(curve[30]?.[1]).toBeCloseTo(0, 12);
        expect(curve[60]?.[0]).toBeCloseTo(1, 12);

        const cycle = computeProofExciterSineCycle({ satType: 0, drive: 0.4, blend: 0.5 });
        expect(cycle).toHaveLength(113);
        expect(cycle[0]?.phaseRatio).toBe(0);
        expect(cycle[0]?.before).toBeCloseTo(0, 12);
        expect(cycle[28]?.before).toBeCloseTo(0.5, 12);
        expect(cycle[28]?.after).toBeCloseTo(
            blendProofExciterSample({ satType: 0, sample: 0.5, drive: 0.4, blend: 0.5 }),
            12
        );
    });

    it('computes 2nd through 11th harmonic levels via 512-sample DFT with linear blend scaling', () => {
        const transistorHarmonics = computeProofExciterBandHarmonicsDb({
            satType: 2,
            drive: 0.8,
            blend: 1,
        });
        expect(transistorHarmonics).toHaveLength(PROOF_EXCITER_TAB_HARMONICS.length);
        // 2nd, 4th, 6th, 8th, 10th are even (indices 0, 2, 4, 6, 8)
        expect(transistorHarmonics[0]).toBeLessThan(-150);
        expect(transistorHarmonics[2]).toBeLessThan(-150);
        expect(transistorHarmonics[4]).toBeLessThan(-150);
        // 3rd harmonic (index 1) is strong
        expect(transistorHarmonics[1]).toBeGreaterThan(-30);

        const tapeFull = computeProofExciterBandHarmonicsDb({ satType: 0, drive: 0.4, blend: 1 });
        const tapeHalf = computeProofExciterBandHarmonicsDb({ satType: 0, drive: 0.4, blend: 0.5 });
        expect(tapeFull[0]).toBeGreaterThan(-45);
        expect(tapeFull[1]).toBeGreaterThan(-45);
        expect((tapeFull[0] ?? 0) - (tapeHalf[0] ?? 0)).toBeCloseTo(20 * Math.log10(2), 4);

        const warmHarmonics = computeProofExciterBandHarmonicsDb({ satType: 3, drive: 0.7, blend: 0.6 });
        expect(warmHarmonics[0]).toBeGreaterThan(-60);
        expect(warmHarmonics[1]).toBeGreaterThan(-60);
    });
});
