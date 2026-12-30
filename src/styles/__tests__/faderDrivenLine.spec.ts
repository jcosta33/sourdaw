import { describe, expect, it } from 'vitest';

import { contrastRatio, readThemeToken, THEMES } from '../testing/themeTokens';

describe('the line at the level automation holds on a fader', () => {
    it.each(THEMES)('stands at 3:1 or better on the %s slot', (theme) => {
        const line = readThemeToken(theme, '--color-fader-driven');
        const slot = readThemeToken(theme, '--color-fader-slot');

        expect(contrastRatio(line, slot)).toBeGreaterThanOrEqual(3);
    });

    it('takes the tone of the automation sign in dark', () => {
        expect(readThemeToken('dark', '--color-fader-driven')).toBe(readThemeToken('dark', '--color-text-tertiary'));
    });
});
