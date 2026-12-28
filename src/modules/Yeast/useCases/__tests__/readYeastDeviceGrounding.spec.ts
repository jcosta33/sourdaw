import { describe, expect, it } from 'vitest';

import { defaultStep, MAX_ARP_PATTERN_LENGTH } from '../../models/ArpPattern';
import { parseYeastArpPattern } from '../readYeastDeviceGrounding';

describe('strict Yeast command pattern admission', () => {
    it('accepts exact codec-supported steps and returns an independent copy', () => {
        const steps = [
            {
                ...defaultStep(),
                noteSelector: { type: 'index' as const, index: 127 },
                velocity: 127,
                gateMul: 2,
                octaveOffset: -3,
                semitoneOffset: 12,
                probability: 0,
                ratchet: 4,
            },
        ];
        const parsed = parseYeastArpPattern(steps);
        expect(parsed).toEqual(steps);
        expect(parsed).not.toBe(steps);
        expect(parsed?.[0]).not.toBe(steps[0]);
    });

    it.each(
        [
            [],
            Array(2),
            Array.from({ length: MAX_ARP_PATTERN_LENGTH + 1 }, defaultStep),
            [{ ...defaultStep(), unexpected: true }],
            [{ ...defaultStep(), noteSelector: { type: 'next', index: 1 } }],
            [{ ...defaultStep(), noteSelector: { type: 'index', index: 128 } }],
            [{ ...defaultStep(), noteSelector: { type: 'index', index: 1.5 } }],
            [{ ...defaultStep(), noteSelector: { type: 'index' } }],
            [{ ...defaultStep(), stepType: 'unknown' }],
            [{ ...defaultStep(), velocity: 0 }],
            [{ ...defaultStep(), velocity: 1.5 }],
            [{ ...defaultStep(), gateMul: Number.NaN }],
            [{ ...defaultStep(), gateMul: Infinity }],
            [{ ...defaultStep(), gateMul: 2.1 }],
            [{ ...defaultStep(), octaveOffset: 4 }],
            [{ ...defaultStep(), semitoneOffset: -13 }],
            [{ ...defaultStep(), probability: 1.1 }],
            [{ ...defaultStep(), ratchet: 5 }],
        ].map((steps) => [steps])
    )('rejects malformed, noncanonical or out-of-range input %#', (steps) => {
        expect(parseYeastArpPattern(steps)).toBeNull();
    });
});
