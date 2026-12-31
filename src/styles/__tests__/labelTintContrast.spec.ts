import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { alphaOf, contrastRatio, mix, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

type Ground = (theme: Theme) => string;

type Place = { source: string; grounds: Readonly<Record<string, Ground>> };

const groundOf = (token: string) => (theme: Theme) => readThemeToken(theme, token);
const emptyStateStop = (sheen: number) => (theme: Theme) =>
    mix('#fff9f2', readThemeToken(theme, '--color-bg-recess'), sheen);

const panel = groundOf('--color-surface-base');
const inspector = groundOf('--color-surface-tray');
const card = groundOf('--color-surface-base');
const hoveredCard = groundOf('--color-surface-raised');
const audioAiCard = (theme: Theme) => mix(hoveredCard(theme), inspector(theme), 0.5);

const emptyState = {
    'the top of an empty state': emptyStateStop(0.018),
    'the bottom of an empty state': emptyStateStop(0.008),
};

const INSPECTOR = 'src/modules/TimelineEditor/presentations/views/Inspector';

const PLACES: readonly Place[] = [
    {
        source: 'src/modules/SessionLauncher/presentations/views/SessionView.tsx',
        grounds: { 'the Session panel': panel },
    },
    {
        source: `${INSPECTOR}/ClipAudioAiSection.tsx`,
        grounds: { 'an audio AI card': audioAiCard },
    },
    {
        source: `${INSPECTOR}/TrackClipsSection.tsx`,
        grounds: { 'a clip card': card, 'a hovered clip card': hoveredCard },
    },
    {
        source: `${INSPECTOR}/clipMidiAi/ClipMidiAiModelSections.tsx`,
        grounds: { 'the Inspector': inspector, ...emptyState },
    },
    {
        source: `${INSPECTOR}/clipMidiAi/ClipMidiAiVocalsSection.tsx`,
        grounds: { 'the Inspector': inspector, ...emptyState },
    },
];

// A fill behind a variant such as `hover:` is not at rest, and a solid fill is a dot or a bar, not a label's ground.
const RESTING_FILL = /(?<![^\s'"`])bg-\[var\((--color-[\w-]+)\)\]\/([^\s'"`]+)/gu;

const restingFillsIn = (source: string): { colour: string; strength: string }[] => {
    const text = readFileSync(resolve(process.cwd(), source), 'utf8');
    const fills = new Map(
        Array.from(text.matchAll(RESTING_FILL), ([className, colour = '', strength = '']) => {
            if (!/^(?:\d+|\(--[\w-]+\))$/u.test(strength)) {
                throw new Error(`Cannot read the strength of ${className} in ${source}`);
            }
            return [className, { colour, strength }];
        })
    );
    return [...fills.values()];
};

const labels = PLACES.flatMap(({ source, grounds }) =>
    restingFillsIn(source).flatMap((fill) =>
        Object.entries(grounds).map(([ground, readGround]) => ({
            ...fill,
            file: source.slice(source.lastIndexOf('/') + 1),
            ground,
            readGround,
        }))
    )
);

describe('tinted label contrast', () => {
    it.each(PLACES)('should find a tinted label in $source', ({ source }) => {
        expect(restingFillsIn(source)).not.toEqual([]);
    });

    it('should tint more faintly in light than in dark', () => {
        const share = '(--label-tint-share)';

        expect(alphaOf('light', share)).toBeLessThan(alphaOf('dark', share));
    });

    describe.each(THEMES)('%s', (theme) => {
        it.each(labels)(
            'should keep $colour/$strength in $file at 4.5:1 on $ground',
            ({ colour, strength, readGround }) => {
                const text = readThemeToken(theme, colour);
                const tinted = mix(text, readGround(theme), alphaOf(theme, strength));

                expect(contrastRatio(text, tinted)).toBeGreaterThanOrEqual(4.5);
            }
        );
    });
});
