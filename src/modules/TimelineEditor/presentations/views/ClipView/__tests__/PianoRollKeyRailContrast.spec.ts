import { describe, expect, it } from 'vitest';

import { readStylesheet } from '#/styles/testing/readStylesheet';
import { contrastRatio } from '#/styles/testing/themeTokens';

const surfaces = readStylesheet('src/styles/main/surfaces.css');

function declarationOf(utility: string, property: string): string {
    const block = new RegExp(`@utility ${utility} \\{([^}]*)\\}`, 'u').exec(surfaces)?.[1] ?? '';
    const value = new RegExp(`(?:^|\\s)${property}:\\s*([^;]+);`, 'u').exec(block)?.[1];
    if (value === undefined) {
        throw new Error(`${utility} declares no ${property}`);
    }
    return value;
}

function coloursIn(value: string): string[] {
    return value.match(/#[\da-f]{6}/giu) ?? [];
}

describe('piano roll key names', () => {
    it('reads at 4.5:1 across the whole white key', () => {
        const [ink = ''] = coloursIn(declarationOf('piano-key-name', 'color'));
        const grounds = coloursIn(declarationOf('piano-key-white', 'background'));

        expect(grounds).toHaveLength(2);
        for (const ground of grounds) {
            expect(contrastRatio(ink, ground)).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('reads at 4.5:1 on the plate it brings onto a black key', () => {
        const [ink = ''] = coloursIn(declarationOf('piano-key-name-on-black', 'color'));
        const [plate = ''] = coloursIn(declarationOf('piano-key-name-on-black', 'background-color'));

        expect(contrastRatio(ink, plate)).toBeGreaterThanOrEqual(4.5);
    });
});
