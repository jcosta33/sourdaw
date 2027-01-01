import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { DEFAULT_PARAMS, type ProofChamberEngineState } from '../../../models/ProofChamberState';
import {
    FDN_SWAY_RATES,
    PLATE_HALF_DELAYS,
    PLATE_INPUT_DIFFUSER_DELAYS,
    PLATE_LEFT_TAPS,
    PLATE_REF_RATE,
    PLATE_RIGHT_TAPS,
    SIGNAL_FLOW_SAMPLE_RATE,
    SPRING_DISPERSION_STAGES,
    computeFdnLineLengths,
    computeSignalFlowReadout,
    computeSignalFlowWindowMs,
    simulateSignalFlowResponse,
} from '../signalFlowDsp';

const CRATE_SRC = resolve(process.cwd(), 'crates/proof-chamber/src');

function readRustSource(relativePath: string): string {
    return readFileSync(resolve(CRATE_SRC, relativePath), 'utf8');
}

function parseRustNumberArray(source: string, constName: string): number[] {
    const match = new RegExp(`const ${constName}[^=]*=\\s*\\[([\\s\\S]*?)\\];`, 'u').exec(source);
    if (!match?.[1]) {
        throw new TypeError(`Missing Rust array ${constName}`);
    }
    const nonEmptyParts = match[1]
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
    return nonEmptyParts.map(Number);
}

function parseRustTapTuples(source: string, constName: string): [number, number, number][] {
    const match = new RegExp(`const ${constName}[^=]*=\\s*\\[([\\s\\S]*?)\\];`, 'u').exec(source);
    if (!match?.[1]) {
        throw new TypeError(`Missing Rust tap table ${constName}`);
    }
    return Array.from(match[1].matchAll(/\((\d+),\s*(\d+),\s*(-?\d+(?:\.\d+)?)\)/gu), ([, line, pos, gain]) => [
        Number(line),
        Number(pos),
        Number(gain),
    ]);
}

function parseRustScalar(source: string, constName: string): number {
    const match = new RegExp(`const ${constName}[^=]*=\\s*(-?\\d+(?:\\.\\d+)?);`, 'u').exec(source);
    if (!match?.[1]) {
        throw new TypeError(`Missing Rust scalar ${constName}`);
    }
    return Number(match[1]);
}

const CATHEDRAL_EDITED: ProofChamberEngineState = {
    ...DEFAULT_PARAMS,
    algorithm: 'plate',
    predelay: 40,
    size: 1,
    earlyLateBalance: 0.6,
    decay: 0.85,
    damping: 0.2,
    diffusion: 0.9,
    density: 1,
    gravity: 0.5,
    modDepth: 0.4,
    saturation: true,
    width: 1.2,
    lowCut: 120,
    highCut: 8000,
    decayEq0: 0.6,
    decayEq1: 1.25,
    decayEq2: 1,
    decayEq3: 0.8,
    decayEq4: 1.2,
    decayEq5: 0.7,
};

function peakAmplitude(samples: Float32Array): number {
    let peak = 0;
    for (const sample of samples) {
        const abs = Math.abs(sample);
        if (abs > peak) {
            peak = abs;
        }
    }
    return peak;
}

describe('signalFlowDsp Rust parity', () => {
    it('matches Plate reference rate, diffuser delays, half delays, and 14 output taps in chamber.rs', () => {
        const chamber = readRustSource('proof_chamber/chamber.rs');

        expect(PLATE_REF_RATE).toBe(parseRustScalar(chamber, 'REF_RATE'));
        expect([...PLATE_INPUT_DIFFUSER_DELAYS]).toEqual(parseRustNumberArray(chamber, 'INPUT_DIFF_DELAYS'));
        expect([...PLATE_HALF_DELAYS[0]]).toEqual([
            parseRustScalar(chamber, 'LEFT_MOD_AP_DELAY'),
            parseRustScalar(chamber, 'LEFT_DELAY_1'),
            parseRustScalar(chamber, 'LEFT_AP_DELAY'),
            parseRustScalar(chamber, 'LEFT_DELAY_2'),
        ]);
        expect([...PLATE_HALF_DELAYS[1]]).toEqual([
            parseRustScalar(chamber, 'RIGHT_MOD_AP_DELAY'),
            parseRustScalar(chamber, 'RIGHT_DELAY_1'),
            parseRustScalar(chamber, 'RIGHT_AP_DELAY'),
            parseRustScalar(chamber, 'RIGHT_DELAY_2'),
        ]);
        expect(PLATE_LEFT_TAPS.map((tap) => [...tap])).toEqual(parseRustTapTuples(chamber, 'LEFT_TAPS'));
        expect(PLATE_RIGHT_TAPS.map((tap) => [...tap])).toEqual(parseRustTapTuples(chamber, 'RIGHT_TAPS'));
    });

    it('matches FDN sway rates, Spring dispersion count, and Reverse window constants', () => {
        const fdn = readRustSource('fdn.rs');
        const spring = readRustSource('spring.rs');
        const reverse = readRustSource('reverse.rs');

        expect([...FDN_SWAY_RATES]).toEqual(parseRustNumberArray(fdn, 'BASE_FREQS'));
        expect(SPRING_DISPERSION_STAGES).toBe(parseRustScalar(spring, 'NUM_DISPERSION_STAGES'));
        expect(parseRustScalar(reverse, 'MAX_REVERSE_SECONDS')).toBe(3);
        expect(parseRustScalar(reverse, 'CROSSFADE_SECONDS')).toBe(0.015);
    });
});

describe('signalFlowDsp calculations and impulse simulation', () => {
    it('computes distinct prime delay line lengths for FDN 8 and FDN 16 inside the size window', () => {
        const lengths8 = computeFdnLineLengths(8, 0);
        const lengths16 = computeFdnLineLengths(16, 1);

        expect(lengths8).toHaveLength(8);
        expect(new Set(lengths8).size).toBe(8);
        expect(lengths8[0]).toBeGreaterThanOrEqual(10 * 48 - 10);
        expect(lengths8[7]).toBeLessThanOrEqual(30 * 48 + 30);

        expect(lengths16).toHaveLength(16);
        expect(new Set(lengths16).size).toBe(16);
        expect(lengths16[0]).toBeGreaterThanOrEqual(30 * 48 - 10);
        expect(lengths16[15]).toBeLessThanOrEqual(80 * 48 + 30);
    });

    it('computes pass readouts for Plate, FDN, Spring, Reverse, and Freeze', () => {
        const plateReadout = computeSignalFlowReadout(CATHEDRAL_EDITED);
        expect(plateReadout.heading).toBe('Each pass');
        expect(plateReadout.items[0]?.value).toBe('363 ms');
        expect(plateReadout.items[1]).toEqual({ label: '200 Hz', value: '−2.9 dB', swatch: 'band' });
        expect(plateReadout.items[2]).toEqual({ label: '8 kHz', value: '−3.9 dB', swatch: 'core' });

        const fdnReadout = computeSignalFlowReadout({ ...CATHEDRAL_EDITED, algorithm: 'fdn-16', decay: 0.5 });
        expect(fdnReadout.items[0]?.value).toBe('30 to 80 ms');
        expect(fdnReadout.items[1]).toEqual({ label: '200 Hz', value: '−1.8 dB', swatch: 'band' });
        expect(fdnReadout.items[2]).toEqual({ label: '8 kHz', value: '−2.5 dB', swatch: 'core' });

        const springReadout = computeSignalFlowReadout({ ...CATHEDRAL_EDITED, algorithm: 'spring' });
        expect(springReadout.items[0]?.value).toBe('300 ms');
        expect(springReadout.items[1]?.swatch).toBeNull();
        expect(springReadout.items[2]?.swatch).toBeNull();

        const frozenReadout = computeSignalFlowReadout({ ...CATHEDRAL_EDITED, freeze: true });
        expect(frozenReadout.items[1]?.value).toBe('0.0 dB');
        expect(frozenReadout.items[2]?.value).toBe('0.0 dB');

        const reverseReadout = computeSignalFlowReadout({ ...CATHEDRAL_EDITED, algorithm: 'reverse' });
        expect(reverseReadout).toEqual({
            heading: 'Played backwards',
            items: [
                { label: 'Window', value: '3.0 s', swatch: null },
                { label: 'Level', value: '−1.4 dB', swatch: null },
            ],
        });
    });

    it('scales the diagram window cleanly across algorithms and parameters', () => {
        expect(computeSignalFlowWindowMs(CATHEDRAL_EDITED)).toBe(1000);
        expect(computeSignalFlowWindowMs({ ...CATHEDRAL_EDITED, predelay: 400 })).toBe(1250);
        expect(computeSignalFlowWindowMs({ ...CATHEDRAL_EDITED, algorithm: 'fdn-8' })).toBe(500);
        expect(computeSignalFlowWindowMs({ ...CATHEDRAL_EDITED, algorithm: 'spring' })).toBe(1200);
        expect(computeSignalFlowWindowMs({ ...CATHEDRAL_EDITED, algorithm: 'reverse', size: 1 })).toBe(9000);
    });

    it.each([
        { name: 'plate', overrides: { algorithm: 'plate' as const } },
        { name: 'plate frozen', overrides: { algorithm: 'plate' as const, freeze: true } },
        { name: 'plate shimmer', overrides: { algorithm: 'plate' as const, shimmer: true } },
        { name: 'fdn-8', overrides: { algorithm: 'fdn-8' as const } },
        { name: 'fdn-16', overrides: { algorithm: 'fdn-16' as const } },
        { name: 'spring', overrides: { algorithm: 'spring' as const } },
        { name: 'reverse', overrides: { algorithm: 'reverse' as const, size: 0 } },
    ])('simulates a finite, non-zero 48 kHz impulse response for $name', ({ overrides }) => {
        const params: ProofChamberEngineState = { ...CATHEDRAL_EDITED, ...overrides };
        const windowMs = Math.min(computeSignalFlowWindowMs(params), 1500);
        const [left, right] = simulateSignalFlowResponse(params, windowMs);

        expect(left).toHaveLength(Math.round((windowMs * SIGNAL_FLOW_SAMPLE_RATE) / 1000));
        expect(right).toHaveLength(left.length);
        expect(peakAmplitude(left)).toBeGreaterThan(0.001);
        expect(peakAmplitude(right)).toBeGreaterThan(0.001);
    });
});
