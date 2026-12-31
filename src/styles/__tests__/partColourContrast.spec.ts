import { describe, expect, it } from 'vitest';

import { contrastRatio, darkDeclarations, lightDeclarations, readThemeToken, THEMES } from '../testing/themeTokens';

const SURFACES = [
    '--surface-base',
    '--surface-default',
    '--surface-plate-top',
    '--surface-raised',
    '--surface-overlay',
    '--surface-dialog',
    '--color-recess-floor',
];

const partTokensIn = (declarations: ReadonlyMap<string, string>): string[] =>
    Array.from(declarations.keys())
        .filter((name) => name.startsWith('--color-part-'))
        .sort();

const partTokens = partTokensIn(darkDeclarations);

describe('part colour contrast on the knob track and screen (WCAG 1.4.11)', () => {
    it('should give every part a colour in both themes', () => {
        expect(partTokens).not.toEqual([]);
        expect(partTokensIn(lightDeclarations)).toEqual(partTokens);
    });

    it('should leave --part-color to the panel, not the theme', () => {
        expect(darkDeclarations.has('--part-color')).toBe(false);
        expect(lightDeclarations.has('--part-color')).toBe(false);
    });

    describe.each(THEMES)('%s', (theme) => {
        it.each(partTokens)('should keep %s at 3:1 or more against the knob track', (token) => {
            const ratio = contrastRatio(readThemeToken(theme, token), readThemeToken(theme, '--color-knob-track'));

            expect(ratio).toBeGreaterThanOrEqual(3);
        });

        it.each(partTokens)('should keep %s at 3:1 or more against the screen', (token) => {
            const ratio = contrastRatio(readThemeToken(theme, token), readThemeToken(theme, '--color-screen'));

            expect(ratio).toBeGreaterThanOrEqual(3);
        });

        it.each(
            partTokens.flatMap((token) => SURFACES.map((surface) => [token, surface] as const))
        )('should keep %s at 4.5:1 or more against %s', (token, surface) => {
            const ratio = contrastRatio(readThemeToken(theme, token), readThemeToken(theme, surface));

            expect(ratio).toBeGreaterThanOrEqual(4.5);
        });
    });
});
