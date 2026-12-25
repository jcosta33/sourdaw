import { describe, expect, it } from 'vitest';

import { contrastRatio, mixInOklab, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

// Every device a browser card can show, by the id its colour token is named after.
const DEVICE_IDS = [
    'fermenter',
    'toaster',
    'levain',
    'crumbs',
    'grand-boule',
    'dutch-oven',
    'gluten',
    'grinder',
    'bacteria',
    'crust',
    'proof',
    'yeast',
    'scoring',
] as const;

/**
 * The grounds a card's name, kind and art sit on, at rest and pointed at. The card's gradient runs from the
 * device tint at its centre to the floor at its edge, so the text is checked on both the floor and the full tint.
 */
function cardGrounds(theme: Theme, device: string): { rest: string[]; pointedAt: string[] } {
    const floor = readThemeToken(theme, '--color-card-floor');
    const floorHover = readThemeToken(theme, '--color-card-floor-hover');
    const colour = readThemeToken(theme, `--color-device-${device}`);
    const tint = Number.parseFloat(readThemeToken(theme, '--card-tint')) / 100;
    const tintHover = Number.parseFloat(readThemeToken(theme, '--card-tint-hover')) / 100;

    return {
        rest: [floor, mixInOklab(colour, floor, tint)],
        pointedAt: [floorHover, mixInOklab(colour, floorHover, tintHover)],
    };
}

/** The lowest contrast of `foreground` over every ground the card can show it on. */
function lowestRatio(foreground: string, grounds: string[]): number {
    return Math.min(...grounds.map((ground) => contrastRatio(foreground, ground)));
}

describe('browser device cards', () => {
    it.each(THEMES)('keeps every device name at 4.5:1 on its card in %s', (theme) => {
        const name = readThemeToken(theme, '--color-text-primary');
        const shortfalls = DEVICE_IDS.flatMap((device) => {
            const { rest, pointedAt } = cardGrounds(theme, device);
            return [lowestRatio(name, rest), lowestRatio(name, pointedAt)]
                .filter((ratio) => ratio < 4.5)
                .map((ratio) => `${device} ${ratio.toFixed(2)}`);
        });

        expect(shortfalls).toEqual([]);
    });

    it.each(THEMES)('keeps every device kind at 4.5:1 on its card in %s', (theme) => {
        const share = Number.parseFloat(readThemeToken(theme, '--card-kind-share')) / 100;
        const shortfalls = DEVICE_IDS.flatMap((device) => {
            const kind = mixInOklab(readThemeToken(theme, `--color-device-${device}`), '#000000', share);
            const { rest, pointedAt } = cardGrounds(theme, device);
            return [lowestRatio(kind, rest), lowestRatio(kind, pointedAt)]
                .filter((ratio) => ratio < 4.5)
                .map((ratio) => `${device} ${ratio.toFixed(2)}`);
        });

        expect(shortfalls).toEqual([]);
    });

    it.each(THEMES)('keeps every device art at 3:1 on its card in %s', (theme) => {
        const shortfalls = DEVICE_IDS.flatMap((device) => {
            const art = readThemeToken(theme, `--color-device-${device}`);
            const { rest, pointedAt } = cardGrounds(theme, device);
            return [lowestRatio(art, rest), lowestRatio(art, pointedAt)]
                .filter((ratio) => ratio < 3)
                .map((ratio) => `${device} ${ratio.toFixed(2)}`);
        });

        expect(shortfalls).toEqual([]);
    });
});
