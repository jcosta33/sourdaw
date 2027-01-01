import { describe, it, expect } from 'vitest';

import {
    CLIP_COLOR_PRESETS,
    CLIP_COLOR_SWATCHES,
    TRACK_COLOR_PRESETS,
    TRACK_COLOR_SWATCHES,
} from '../colorPresets';

describe('colorPresets', () => {
    it('should export TRACK_COLOR_PRESETS as 12 oklch strings', () => {
        expect(TRACK_COLOR_PRESETS).toHaveLength(12);
        for (const context of TRACK_COLOR_PRESETS) {
            expect(context).toMatch(/^oklch\(/);
        }
    });

    it('should export CLIP_COLOR_PRESETS as 8 oklch strings', () => {
        expect(CLIP_COLOR_PRESETS).toHaveLength(8);
        for (const context of CLIP_COLOR_PRESETS) {
            expect(context).toMatch(/^oklch\(/);
        }
    });

    it('should align clip presets with the first track palette entries', () => {
        expect(TRACK_COLOR_PRESETS.slice(0, CLIP_COLOR_PRESETS.length)).toEqual(CLIP_COLOR_PRESETS);
    });

    it('should export TRACK_COLOR_SWATCHES aligned with TRACK_COLOR_PRESETS and 12 distinct spoken labels', () => {
        expect(TRACK_COLOR_SWATCHES).toHaveLength(TRACK_COLOR_PRESETS.length);
        expect(TRACK_COLOR_SWATCHES.map((swatch) => swatch.value)).toEqual(TRACK_COLOR_PRESETS);

        const labels = TRACK_COLOR_SWATCHES.map((swatch) => swatch.label);
        expect(new Set(labels).size).toBe(12);
        for (const label of labels) {
            expect(label).toMatch(/^Set color /);
            expect(label).not.toContain('oklch');
            expect(label).not.toMatch(/\d/);
        }
    });

    it('should export CLIP_COLOR_SWATCHES aligned with CLIP_COLOR_PRESETS and the first 8 track swatches', () => {
        expect(CLIP_COLOR_SWATCHES).toHaveLength(CLIP_COLOR_PRESETS.length);
        expect(CLIP_COLOR_SWATCHES.map((swatch) => swatch.value)).toEqual(CLIP_COLOR_PRESETS);
        expect(CLIP_COLOR_SWATCHES).toEqual(TRACK_COLOR_SWATCHES.slice(0, 8));
    });
});
