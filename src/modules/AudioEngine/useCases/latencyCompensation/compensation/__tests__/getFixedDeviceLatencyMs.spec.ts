/**
 * The fixed latency of a device type depends on the type and the sample rate
 * alone: it reads no `externalLatencyRegistry` entry (#7639).
 */

import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { registerBuiltinFaustDSP } from '#/modules/PluginHost/useCases';

import { externalLatencyRegistry } from '../externalLatencyRegistry';
import { getFixedDeviceLatencyMs } from '../getFixedDeviceLatencyMs';

describe('getFixedDeviceLatencyMs', () => {
    beforeAll(() => {
        registerBuiltinFaustDSP();
    });

    beforeEach(() => {
        externalLatencyRegistry.clear();
    });

    it.each([
        { branch: 'hosted plugin', type: 'external-plugin', sampleRate: 48_000, expected: 0 },
        {
            branch: 'Faust module with a delay line',
            type: 'faust-brick-wall-limiter',
            sampleRate: 48_000,
            expected: 10,
        },
        { branch: 'Faust module without one', type: 'faust-zita-rev1-reverb', sampleRate: 48_000, expected: 0 },
        {
            branch: 'sidechain compressor at 44.1 kHz',
            type: 'builtin-sidechain-compressor',
            sampleRate: 44_100,
            expected: (128 / 44_100) * 1000,
        },
        {
            branch: 'sidechain compressor at 96 kHz',
            type: 'builtin-sidechain-compressor',
            sampleRate: 96_000,
            expected: (128 / 96_000) * 1000,
        },
        { branch: 'Web Audio built-in with lookahead', type: 'builtin-compressor', sampleRate: 48_000, expected: 6 },
        { branch: 'Web Audio built-in without lookahead', type: 'builtin-eq', sampleRate: 48_000, expected: 0 },
        { branch: 'type with no entry', type: 'Drum Comp', sampleRate: 48_000, expected: 0 },
    ])('$branch: $type reads $expected ms', ({ type, sampleRate, expected }) => {
        expect(getFixedDeviceLatencyMs(type, sampleRate)).toBe(expected);
    });

    it('ignores a registry entry for any device', () => {
        externalLatencyRegistry.set('faust-brick-wall-limiter', 25);
        externalLatencyRegistry.set('builtin-sidechain-compressor', 25);
        externalLatencyRegistry.set('builtin-eq', 25);

        expect([
            getFixedDeviceLatencyMs('faust-brick-wall-limiter', 48_000),
            getFixedDeviceLatencyMs('builtin-sidechain-compressor', 48_000),
            getFixedDeviceLatencyMs('builtin-eq', 48_000),
        ]).toEqual([10, (128 / 48_000) * 1000, 0]);
    });
});
