import { describe, expect, it } from 'vitest';

import { getToasterPresetSummaries } from '../../../../useCases/getToasterPresetSummaries';
import { getKitCategoryLabel } from '../kitCategory';

const EXPECTED_LABELS: Record<string, string> = {
    init: 'Starter',
    '808': '808',
    '909': '909',
    trap: 'Trap',
    lofi: 'Lo-fi',
    techno: 'Techno',
    dnb: 'DnB',
    house: 'House',
    industrial: 'Industrial',
    ambient: 'Ambient',
    reggaeton: 'Reggaeton',
    acoustic: 'Acoustic',
    world: 'World',
    edm: 'EDM',
    jazz: 'Jazz',
    sp1200: 'SP-1200',
    cinematic: 'Cinematic',
    garage: 'Garage',
    afrobeat: 'Afrobeat',
    fm: 'FM',
    glitch: 'Glitch',
    latin: 'Latin',
};

describe('getKitCategoryLabel', () => {
    it.each(getToasterPresetSummaries())('has a written label for the category of $name', ({ tags }) => {
        const category = tags[1] ?? '';

        expect(Object.keys(EXPECTED_LABELS)).toContain(category);
        expect(getKitCategoryLabel(category)).toBe(EXPECTED_LABELS[category]);
    });

    it('shows a category it does not know with a capital first letter', () => {
        expect(getKitCategoryLabel('vaporwave')).toBe('Vaporwave');
    });
});
