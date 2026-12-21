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

    it('refuses an unknown pattern or rate', () => {
        expect(readArpeggioSettings({ pattern: 'sideways' })).toBeNull();
        expect(readArpeggioSettings({ rate: 0 })).toBeNull();
    });
});
