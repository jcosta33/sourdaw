import { describe, expect, it } from 'vitest';

import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { crustRoutingDiffersFromDefault } from '../crustRoutingDiffersFromDefault';

const fromInit = (changes: Partial<CrustPatch>): CrustPatch => ({ ...DEFAULT_CRUST_PATCH, ...changes });

describe('crustRoutingDiffersFromDefault', () => {
    it('is off for the default patch', () => {
        expect(crustRoutingDiffersFromDefault(DEFAULT_CRUST_PATCH)).toBe(false);
    });

    it.each<[string, Partial<CrustPatch>]>([
        ['the punchy style', { style: 'punchy', algorithm: 'punchy' }],
        ['the loud style', { style: 'loud', algorithm: 'wall' }],
        ['the wall algorithm alone', { algorithm: 'wall' }],
        ['the multiband setting', { multiBand: '3band' }],
        ['the stereo mode', { stereoMode: 'ms' }],
        ['the dither', { dither: 'powr2' }],
    ])('is on for %s', (_setting, changes) => {
        expect(crustRoutingDiffersFromDefault(fromInit(changes))).toBe(true);
    });

    it('stays off when the running algorithm is one no style stands for', () => {
        expect(crustRoutingDiffersFromDefault(fromInit({ algorithm: 'dynamic' }))).toBe(false);
    });

    it('stays off when only the saved style field differs', () => {
        expect(crustRoutingDiffersFromDefault(fromInit({ style: 'loud' }))).toBe(false);
    });

    it('stays off when only the bit depth differs', () => {
        expect(crustRoutingDiffersFromDefault(fromInit({ outputBitDepth: 32 }))).toBe(false);
    });
});
