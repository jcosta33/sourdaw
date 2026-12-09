/**
 * The fixed latency of a device type depends on the type alone: it reads no
 * `externalLatencyRegistry` entry (#7639).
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
        { branch: 'hosted plugin', type: 'external-plugin', expected: 0 },
        { branch: 'Faust module with a delay line', type: 'faust-brick-wall-limiter', expected: 10 },
        { branch: 'Faust module without one', type: 'faust-zita-rev1-reverb', expected: 0 },
        {
            branch: 'sidechain compressor, whose worklet adds no delay',
            type: 'builtin-sidechain-compressor',
            expected: 0,
        },
        { branch: 'Web Audio built-in with lookahead', type: 'builtin-compressor', expected: 6 },
        { branch: 'Web Audio built-in without lookahead', type: 'builtin-eq', expected: 0 },
        { branch: 'type with no entry', type: 'Drum Comp', expected: 0 },
    ])('$branch: $type reads $expected ms', ({ type, expected }) => {
        expect(getFixedDeviceLatencyMs(type)).toBe(expected);
    });

    it('ignores a registry entry for any device', () => {
        externalLatencyRegistry.set('faust-brick-wall-limiter', 25);
        externalLatencyRegistry.set('builtin-sidechain-compressor', 25);
        externalLatencyRegistry.set('builtin-eq', 25);

        expect([
            getFixedDeviceLatencyMs('faust-brick-wall-limiter'),
            getFixedDeviceLatencyMs('builtin-sidechain-compressor'),
            getFixedDeviceLatencyMs('builtin-eq'),
        ]).toEqual([10, 0, 0]);
    });
});
