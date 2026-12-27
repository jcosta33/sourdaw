import { describe, it, expect } from 'vitest';

import { readArpeggioSettings } from '../readArpeggioSettings';

describe('readArpeggioSettings', () => {
    it('fills the defaults', () => {
        expect(readArpeggioSettings({})).toEqual({ pattern: 'up', rate: 16, octaves: 1, gatePercent: 80 });
    });

    it('keeps the named settings', () => {
        expect(readArpeggioSettings({ pattern: 'down', rate: 8, octaves: 2, gate: 50 })).toEqual({
            pattern: 'down',
            rate: 8,
            octaves: 2,
            gatePercent: 50,
        });
    });

    it.each([
        ['octaves', 0],
        ['octaves', 1.5],
        ['octaves', 5],
        ['octaves', 1e8],
        ['gate', 0],
        ['gate', 101],
        ['gate', Number.NaN],
    ])('refuses %s of %s', (setting, value) => {
        expect(readArpeggioSettings({ [setting]: value })).toBeNull();
    });

    it('accepts the ends of the octave and gate ranges', () => {
        expect(readArpeggioSettings({ octaves: 4, gate: 100 })).not.toBeNull();
        expect(readArpeggioSettings({ octaves: 1, gate: 1 })).not.toBeNull();
    });

    it('refuses an unknown pattern or rate', () => {
        expect(readArpeggioSettings({ pattern: 'sideways' })).toBeNull();
        expect(readArpeggioSettings({ rate: 0 })).toBeNull();
    });
});
