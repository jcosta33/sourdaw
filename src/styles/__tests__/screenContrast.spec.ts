import { describe, expect, it } from 'vitest';

import { contrastRatio, darkDeclarations, lightDeclarations, readThemeToken } from '../testing/themeTokens';

const SCREEN_TOKENS = [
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
];

const screenBed = readThemeToken('dark', '--color-screen');

describe('screen colours stay dark in both themes', () => {
    it('declares every screen token inside @theme', () => {
        for (const name of SCREEN_TOKENS) {
            expect(darkDeclarations.has(name), `${name} in @theme`).toBe(true);
        }
    });

    it.each(SCREEN_TOKENS)('has no :root.light override for %s', (name) => {
        expect(lightDeclarations.has(name)).toBe(false);
    });

    it.each(TEXT_TOKENS)('keeps %s at 4.5:1 or better on the screen bed', (name) => {
        expect(contrastRatio(readThemeToken('dark', name), screenBed)).toBeGreaterThanOrEqual(4.5);
    });

    it.each(GRAPHIC_TOKENS)('keeps %s at 3:1 or better on the screen bed', (name) => {
        expect(contrastRatio(readThemeToken('dark', name), screenBed)).toBeGreaterThanOrEqual(3);
    });
});
