import { describe, expect, it } from 'vitest';

import {
    THEMES,
    contrastRatio,
    darkDeclarations,
    lightDeclarations,
    mix,
    readThemeToken,
} from '../testing/themeTokens';

const SCREEN_COLOUR_TOKENS = [
    '--color-screen',
    '--color-screen-grid',
    '--color-screen-grid-strong',
    '--color-screen-label',
    '--color-screen-trace',
    '--color-screen-trace-wave',
    '--color-screen-trace-stereo',
    '--color-screen-meter-safe',
    '--color-screen-meter-hot',
    '--color-screen-meter-clip',
    '--color-screen-heat',
    '--color-screen-lit',
];

const TEXT_TOKENS = ['--color-screen-label', '--color-screen-lit'];
const GRAPHIC_TOKENS = [
    '--color-screen-trace',
    '--color-screen-trace-wave',
    '--color-screen-trace-stereo',
    '--color-screen-meter-safe',
    '--color-screen-meter-hot',
    '--color-screen-meter-clip',
    '--color-screen-heat',
];
const METER_TOKENS = ['--color-screen-meter-safe', '--color-screen-meter-hot', '--color-screen-meter-clip'];

describe('screen colours meet contrast limits in both themes', () => {
    it('declares every screen colour token inside @theme', () => {
        for (const name of SCREEN_COLOUR_TOKENS) {
            expect(darkDeclarations.has(name), `${name} in @theme`).toBe(true);
        }
    });

    it.each(SCREEN_COLOUR_TOKENS)('has a :root.light override for %s', (name) => {
        expect(lightDeclarations.has(name)).toBe(true);
    });

    describe.each(THEMES)('%s theme', (theme) => {
        const bed = readThemeToken(theme, '--color-screen');

        it.each(TEXT_TOKENS)('keeps %s at 4.5:1 or better on the screen bed', (name) => {
            expect(contrastRatio(readThemeToken(theme, name), bed)).toBeGreaterThanOrEqual(4.5);
        });

        it.each(GRAPHIC_TOKENS)('keeps %s at 3:1 or better on the screen bed', (name) => {
            expect(contrastRatio(readThemeToken(theme, name), bed)).toBeGreaterThanOrEqual(3);
        });
    });

    describe.each(THEMES)('%s dimmed meter bars', (theme) => {
        const bed = readThemeToken(theme, '--color-screen');
        const alpha = Number(readThemeToken(theme, '--screen-dim-alpha'));

        it.each(METER_TOKENS)('keeps %s at 3:1 or better once dimmed by the screen alpha', (name) => {
            const dimmed = mix(readThemeToken(theme, name), bed, alpha);
            expect(contrastRatio(dimmed, bed)).toBeGreaterThanOrEqual(3);
        });

        it.each(METER_TOKENS)('dims %s to less contrast on the screen bed than at full opacity', (name) => {
            const full = readThemeToken(theme, name);
            const dimmed = mix(full, bed, alpha);
            expect(contrastRatio(dimmed, bed)).toBeLessThan(contrastRatio(full, bed));
        });
    });
});
