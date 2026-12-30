/** The launch screen follows the chosen theme, so what it writes and draws is measured in both. */

import { describe, expect, it } from 'vitest';

import { contrastRatio, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

/** The two ends of a plate's sheet. */
const PLATE = ['--surface-plate-top', '--surface-base'] as const;
const FIELD = ['--color-recess-floor'] as const;

type Pairing = {
    what: string;
    colour: string;
    grounds: readonly string[];
    least: number;
};

const PAIRINGS: readonly Pairing[] = [
    { what: 'headings, and names pointed at or focused', colour: '--color-text-primary', grounds: PLATE, least: 4.5 },
    { what: 'names at rest', colour: '--color-name-idle', grounds: PLATE, least: 4.5 },
    { what: 'group titles and key labels', colour: '--color-text-secondary', grounds: PLATE, least: 4.5 },
    { what: 'captions and times', colour: '--color-text-tertiary', grounds: PLATE, least: 4.5 },
    { what: 'unchosen tabs', colour: '--color-choice-idle', grounds: PLATE, least: 4.5 },
    { what: 'the drop text', colour: '--color-text-secondary', grounds: FIELD, least: 4.5 },
    { what: 'the drop drawing', colour: '--color-label-unavailable', grounds: FIELD, least: 3 },
    { what: 'the drop drawing while files are held', colour: '--color-lit', grounds: FIELD, least: 3 },
    { what: 'the focus outline', colour: '--color-border-focus', grounds: [...PLATE, ...FIELD], least: 3 },
];

const measure = (theme: Theme, colour: string, ground: string): number =>
    contrastRatio(readThemeToken(theme, colour), readThemeToken(theme, ground));

describe('a name at rest', () => {
    it('is the secondary tone on dark, under the brighter one it takes when pointed at or focused', () => {
        expect(readThemeToken('dark', '--color-name-idle')).toBe(readThemeToken('dark', '--color-text-secondary'));
        for (const ground of PLATE) {
            expect(measure('dark', '--color-text-primary', ground), ground).toBeGreaterThan(
                measure('dark', '--color-name-idle', ground)
            );
        }
    });

    it('stays the primary tone on light', () => {
        expect(readThemeToken('light', '--color-name-idle')).toBe(readThemeToken('light', '--color-text-primary'));
    });
});

describe.each(THEMES)('the launch screen in the %s theme', (theme) => {
    it.each(PAIRINGS)('keeps $what readable', ({ colour, grounds, least }) => {
        for (const ground of grounds) {
            expect(measure(theme, colour, ground), `${colour} on ${ground}`).toBeGreaterThanOrEqual(least);
        }
    });
});
