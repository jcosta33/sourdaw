import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PAD_COLORS } from '#/utils/UI/padColors';

import { readColour } from '../testing/surfaceBackdrops';
import { contrastRatio, mix, readThemeToken, THEMES, withLightnessAndChroma } from '../testing/themeTokens';

const TEXT_MINIMUM = 4.5;
const DECLARED_TINT =
    '--kit-tint: oklch( from var(--pad) calc(var(--pad-step-top-l) + var(--pad-step-top-l-rise)) calc(var(--pad-step-chroma) + var(--pad-step-chroma-rise)) h );';

const stylesheet = readFileSync(resolve(process.cwd(), 'src/styles/main.css'), 'utf8').replaceAll(/\s+/gu, ' ');

describe.each(THEMES)('Toaster kit tray in %s', (theme) => {
    const well = readThemeToken(theme, '--color-recess-floor');
    const token = (name: string): number => Number(readThemeToken(theme, `--pad-step-${name}`));

    it('keeps the heading of a family readable in every pad colour', () => {
        expect(stylesheet).toContain(DECLARED_TINT);

        const ratios = PAD_COLORS.map((pad) => {
            const lightness = token('top-l') + token('top-l-rise');
            const tint = withLightnessAndChroma(pad, lightness, token('chroma') + token('chroma-rise'));
            return contrastRatio(tint, well);
        });

        expect(Math.min(...ratios)).toBeGreaterThanOrEqual(TEXT_MINIMUM);
    });

    it('keeps the dimmed heading, the names and the chosen name readable', () => {
        const fill = readColour(theme, readThemeToken(theme, '--color-choice-fill'));
        const chosenGround = mix(fill.hex, well, fill.alpha);

        for (const [ink, ground] of [
            ['--color-text-tertiary', well],
            ['--color-text-secondary', well],
            ['--color-text-secondary', chosenGround],
            ['--color-choice', chosenGround],
        ] as const) {
            expect(contrastRatio(readThemeToken(theme, ink), ground), `${ink} on ${ground}`).toBeGreaterThanOrEqual(
                TEXT_MINIMUM
            );
        }
    });

    it('draws the hover fill as a fainter choice fill', () => {
        const fill = readColour(theme, readThemeToken(theme, '--color-choice-fill'));
        const hover = readColour(theme, readThemeToken(theme, '--color-choice-fill-hover'));

        expect(hover.hex).toBe(fill.hex);
        expect(hover.alpha).toBeLessThan(fill.alpha);
    });
});
