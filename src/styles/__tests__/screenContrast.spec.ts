import { describe, expect, it } from 'vitest';

import {
    THEMES,
    contrastRatio,
    darkDeclarations,
    lightDeclarations,
    mix,
    readThemeToken,
    type Theme,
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
    '--color-screen-crumbs',
];

const TEXT_TOKENS = ['--color-screen-label', '--color-screen-lit'];
const GRAPHIC_TOKENS = [
    '--color-screen-crumbs',
    '--color-screen-trace',
    '--color-screen-trace-wave',
    '--color-screen-trace-stereo',
    '--color-screen-meter-safe',
    '--color-screen-meter-hot',
    '--color-screen-meter-clip',
    '--color-screen-heat',
];
const METER_TOKENS = ['--color-screen-meter-safe', '--color-screen-meter-hot', '--color-screen-meter-clip'];

/** The opaque colour a translucent `rgba()` token becomes once it is painted on the screen's bed. */
function paintedOnScreen(theme: Theme, name: string): string {
    const value = readThemeToken(theme, name);
    const channels = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/u.exec(value);
    if (channels === null) {
        throw new Error(`Expected an rgba() colour for ${name}, received ${value}`);
    }
    const [, red = '', green = '', blue = '', alpha = ''] = channels;
    const top = `#${[red, green, blue].map((channel) => Number(channel).toString(16).padStart(2, '0')).join('')}`;

    return mix(top, readThemeToken(theme, '--color-screen'), Number(alpha));
}

/** The screen at the glow's full strength, which no point inside it exceeds. */
function glowOnScreen(theme: Theme): string {
    return paintedOnScreen(theme, '--color-screen-glow');
}

function contrastOnScreen(theme: Theme, name: string): number {
    return contrastRatio(readThemeToken(theme, name), readThemeToken(theme, '--color-screen'));
}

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

describe('a device screen', () => {
    it.each(THEMES)('keeps its labels readable in the %s theme', (theme) => {
        expect(contrastOnScreen(theme, '--color-screen-label')).toBeGreaterThanOrEqual(4.5);
    });

    it.each(THEMES)("shows the sample hall's lit and unlit seats in every part colour in the %s theme", (theme) => {
        const bed = readThemeToken(theme, '--color-screen');
        const restShare = Number.parseFloat(readThemeToken(theme, '--levain-rest-mix')) / 100;

        for (const part of [
            '--color-device-levain',
            '--color-part-sage',
            '--color-part-amber',
            '--color-part-peach',
        ]) {
            const resting = mix(readThemeToken(theme, part), bed, restShare);

            expect(contrastOnScreen(theme, part), `${part} lit`).toBeGreaterThanOrEqual(3);
            expect(contrastRatio(resting, bed), `${part} resting`).toBeGreaterThanOrEqual(3);
        }
    });

    it.each(THEMES)("shows Gluten's curve and its level dot in the %s theme", (theme) => {
        expect(contrastOnScreen(theme, '--color-device-gluten')).toBeGreaterThanOrEqual(3);
        expect(contrastOnScreen(theme, '--color-lit')).toBeGreaterThanOrEqual(3);
    });

    it.each(THEMES)("shows Crust's device colour and its idle saturation curve in the %s theme", (theme) => {
        expect(contrastOnScreen(theme, '--color-device-crust')).toBeGreaterThanOrEqual(3);
        expect(contrastOnScreen(theme, '--color-choice-idle')).toBeGreaterThanOrEqual(3);
    });

    // The figures and the name are 11px text; the needle and both arcs are marks.
    it.each(THEMES)('keeps a needle scale readable over the bed and over its glow in the %s theme', (theme) => {
        for (const bed of [readThemeToken(theme, '--color-screen'), glowOnScreen(theme)]) {
            const on = (name: string): number => contrastRatio(readThemeToken(theme, name), bed);

            expect(on('--color-screen-scale')).toBeGreaterThanOrEqual(4.5);
            expect(on('--color-screen-scale-high')).toBeGreaterThanOrEqual(3);
            expect(on('--color-cap-pointer')).toBeGreaterThanOrEqual(3);
        }
    });

    it.each(THEMES)("shows a level history's marks in the %s theme", (theme) => {
        const bed = readThemeToken(theme, '--color-screen');
        // The reduction line runs along the top of its own 13% fill.
        const reductionFill = mix(readThemeToken(theme, '--color-screen-reduction'), bed, 0.13);

        expect(contrastOnScreen(theme, '--color-screen-reduction')).toBeGreaterThanOrEqual(3);
        expect(contrastRatio(readThemeToken(theme, '--color-screen-reduction'), reductionFill)).toBeGreaterThanOrEqual(
            3
        );
        expect(contrastOnScreen(theme, '--color-screen-before-key')).toBeGreaterThanOrEqual(3);
    });

    it.each(THEMES)("keeps a level history's label readable over the reduction fill in the %s theme", (theme) => {
        const bed = readThemeToken(theme, '--color-screen');
        const reductionFill = mix(readThemeToken(theme, '--color-screen-reduction'), bed, 0.13);

        // The label stands on the screen's colour at 70%, over that fill.
        const ground = mix(bed, reductionFill, 0.7);

        expect(contrastRatio(readThemeToken(theme, '--color-screen-label'), ground)).toBeGreaterThanOrEqual(4.5);
    });

    it.each(THEMES)('tells the level before from the level after in the %s theme', (theme) => {
        const before = readThemeToken(theme, '--color-screen-before');
        const device = readThemeToken(theme, '--color-device-gluten');
        // The level after is a 30% fill of the device's colour, inside a line of that colour.
        const afterOverBefore = mix(device, before, 0.3);

        expect(contrastOnScreen(theme, '--color-screen-before')).toBeGreaterThanOrEqual(1.4);
        expect(contrastRatio(afterOverBefore, before)).toBeGreaterThanOrEqual(1.3);
        expect(contrastRatio(device, before)).toBeGreaterThanOrEqual(3);
    });

    it.each(THEMES)(
        "ranks Gluten's curve over the reference line, and that over the grid, in the %s theme",
        (theme) => {
            const bed = readThemeToken(theme, '--color-screen');
            const grid = paintedOnScreen(theme, '--color-screen-grid');
            const gridContrast = contrastRatio(grid, bed);
            const referenceContrast = contrastOnScreen(theme, '--color-screen-reference');

            expect(contrastRatio(readThemeToken(theme, '--color-device-gluten'), grid)).toBeGreaterThanOrEqual(3);
            expect(referenceContrast).toBeGreaterThanOrEqual(3);
            expect(gridContrast).toBeLessThan(referenceContrast);
            expect(referenceContrast).toBeLessThan(contrastOnScreen(theme, '--color-device-gluten'));
        }
    );
});
