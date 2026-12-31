import { describe, expect, it } from 'vitest';

import { THEMES, contrastRatio, mix, readThemeToken, type Theme } from '../testing/themeTokens';

const GROUNDS = [
    '--surface-deep',
    '--surface-base',
    '--surface-default',
    '--surface-plate-top',
    '--surface-raised',
    '--surface-overlay',
    '--surface-dialog',
];

/** What the tour's dim makes of one of the app's surfaces. */
function dimmed(theme: Theme, ground: string): string {
    const scrim = readThemeToken(theme, '--color-bg-scrim');
    const channels = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/u.exec(scrim);
    if (channels === null) {
        throw new Error(`Expected an rgba() scrim, received ${scrim}`);
    }
    const [, red = '', green = '', blue = '', alpha = ''] = channels;
    const top = `#${[red, green, blue].map((channel) => Number(channel).toString(16).padStart(2, '0')).join('')}`;

    return mix(top, readThemeToken(theme, ground), Number(alpha));
}

describe.each(THEMES)('the tour spotlight ring in the %s theme', (theme) => {
    const ring = readThemeToken(theme, '--color-tour-ring');

    it.each(GROUNDS)('stands 3:1 from the dimmed side of %s', (ground) => {
        expect(contrastRatio(ring, dimmed(theme, ground))).toBeGreaterThanOrEqual(3);
    });

    it.each(GROUNDS)('stands 3:1 from the lit side of %s', (ground) => {
        expect(contrastRatio(ring, readThemeToken(theme, ground))).toBeGreaterThanOrEqual(3);
    });
});
