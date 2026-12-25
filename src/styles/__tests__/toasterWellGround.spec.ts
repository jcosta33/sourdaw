import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { readThemeToken } from '../testing/themeTokens';

const PRESENTATIONS = 'src/modules/Toaster/presentations';

describe("the Toaster pattern and mixer's ground", () => {
    it('is the drawn near black in the dark theme', () => {
        expect(readThemeToken('dark', '--color-bg-well')).toBe('#040303');
    });

    it.each([
        `${PRESENTATIONS}/views/toaster/patternWell.tsx`,
        `${PRESENTATIONS}/views/toaster/sequenceColumn.tsx`,
        `${PRESENTATIONS}/components/stepRowGeometry.ts`,
        `${PRESENTATIONS}/components/StepSequencerRuler.tsx`,
    ])('is taken from the well token by %s', (path) => {
        const source = readFileSync(resolve(process.cwd(), path), 'utf8');

        expect(source).toContain('bg-(--color-bg-well)');
        expect(source).not.toContain('--color-recess-floor');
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
