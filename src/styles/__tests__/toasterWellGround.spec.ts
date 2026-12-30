import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { contrastRatio, readThemeToken, THEMES } from '../testing/themeTokens';

const PRESENTATIONS = 'src/modules/Toaster/presentations';

describe("the Toaster pattern and mixer's ground", () => {
    it('is the drawn near black in the dark theme', () => {
        expect(readThemeToken('dark', '--color-screen')).toBe('#040303');
    });

    it.each([
        `${PRESENTATIONS}/views/toaster/patternWell.tsx`,
        `${PRESENTATIONS}/views/toaster/sequenceColumn.tsx`,
        `${PRESENTATIONS}/components/stepRowGeometry.ts`,
        `${PRESENTATIONS}/components/StepSequencerRuler.tsx`,
    ])('is taken from the screen token by %s', (path) => {
        const source = readFileSync(resolve(process.cwd(), path), 'utf8');

        expect(source).toContain('bg-(--color-screen)');
        expect(source).not.toContain('--color-recess-floor');
    });

    it.each(THEMES)('reads the playing number at 4.5:1 or better on the ground in %s', (theme) => {
        for (const path of [
            `${PRESENTATIONS}/views/toaster/sequenceColumn.tsx`,
            `${PRESENTATIONS}/components/StepSequencerRuler.tsx`,
        ]) {
            expect(readFileSync(resolve(process.cwd(), path), 'utf8'), path).toContain('text-(--color-screen-lit)');
        }

        const lit = readThemeToken(theme, '--color-screen-lit');
        expect(contrastRatio(lit, readThemeToken(theme, '--color-screen'))).toBeGreaterThanOrEqual(4.5);
    });
});

describe("the edge of the Toaster's displays", () => {
    it('is a dark line all round the recess in the dark theme', () => {
        expect(readThemeToken('dark', '--shadow-screen')).toBe(
            'inset 0 0 0 1px var(--color-shadow-edge), var(--shadow-recess)'
        );
    });

    it('is the shared recess alone in the light theme', () => {
        expect(readThemeToken('light', '--shadow-screen')).toBe(readThemeToken('light', '--shadow-recess'));
    });
});
