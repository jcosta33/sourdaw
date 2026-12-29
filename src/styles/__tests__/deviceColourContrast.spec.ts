import { describe, expect, it } from 'vitest';

import { contrastRatio, darkDeclarations, lightDeclarations, readThemeToken, THEMES } from '../testing/themeTokens';

const deviceTokensIn = (declarations: ReadonlyMap<string, string>): string[] =>
    Array.from(declarations.keys())
        .filter((name) => name.startsWith('--color-device-'))
        .sort();

const deviceTokens = deviceTokensIn(darkDeclarations);

describe('device colour contrast on the knob track (WCAG 1.4.11)', () => {
    it('should give every device a colour in both themes', () => {
        expect(deviceTokens).not.toEqual([]);
        expect(deviceTokensIn(lightDeclarations)).toEqual(deviceTokens);
    });

    describe.each(THEMES)('%s', (theme) => {
        it.each(deviceTokens)('should keep %s at 3:1 or more against the knob track', (token) => {
            const ratio = contrastRatio(readThemeToken(theme, token), readThemeToken(theme, '--color-knob-track'));

            expect(ratio).toBeGreaterThanOrEqual(3);
        });
    });
});
