import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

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

const tintedColoursIn = (source: string): string[] => {
    const text = readFileSync(resolve(process.cwd(), source), 'utf8');
    const fills = text.matchAll(/bg-\[var\((--color-[\w-]+)\)\]\/\(--label-tint-share\)/gu);
    return [...new Set(Array.from(fills, (match) => match[1] ?? ''))].sort();
};

const labels = PLACES.flatMap(({ source, grounds }) =>
    tintedColoursIn(source).flatMap((colour) =>
        Object.entries(grounds).map(([ground, readGround]) => ({
            file: source.slice(source.lastIndexOf('/') + 1),
            colour,
            ground,
            readGround,
        }))
    )
);

const tintShare = (theme: Theme): number => Number.parseFloat(readThemeToken(theme, '--label-tint-share')) / 100;

describe('tinted label contrast', () => {
    it.each(PLACES)('should find a tinted label in $source', ({ source }) => {
        expect(tintedColoursIn(source)).not.toEqual([]);
    });

    it('should tint more faintly in light than in dark', () => {
        expect(tintShare('light')).toBeLessThan(tintShare('dark'));
    });

    describe.each(THEMES)('%s', (theme) => {
        it.each(labels)('should keep $colour in $file at 4.5:1 on $ground', ({ colour, readGround }) => {
            const text = readThemeToken(theme, colour);
            const tinted = mix(text, readGround(theme), tintShare(theme));

            expect(contrastRatio(text, tinted)).toBeGreaterThanOrEqual(4.5);
        });
    });
});
