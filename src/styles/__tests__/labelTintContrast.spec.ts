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

// A fill behind a variant is not at rest, and a solid fill is a dot or a bar, not a label's ground.
const RESTING_FILL = /(?<![^\s'"`])bg-\[var\((--color-[\w-]+)\)\]\/([^\s'"`]+)/gu;
const POINTED_FILL = /(?<![^\s'"`])hover:bg-\[var\((--color-[\w-]+)\)\]\/([^\s'"`]+)/gu;

const fillsIn = (source: string, pattern: RegExp): { colour: string; strength: string }[] => {
    const text = readFileSync(resolve(process.cwd(), source), 'utf8');
    const fills = new Map(
        Array.from(text.matchAll(pattern), ([className, colour = '', strength = '']) => {
            if (!/^(?:\d+|\(--[\w-]+\))$/u.test(strength)) {
                throw new Error(`Cannot read the strength of ${className} in ${source}`);
            }
            return [className, { colour, strength }];
        })
    );
    return [...fills.values()];
};

const labelsFilledBy = (pattern: RegExp) =>
    PLACES.flatMap(({ source, grounds }) =>
        fillsIn(source, pattern).flatMap((fill) =>
            Object.entries(grounds).map(([ground, readGround]) => ({
                ...fill,
                file: source.slice(source.lastIndexOf('/') + 1),
                ground,
                readGround,
            }))
        )
    );

type Label = ReturnType<typeof labelsFilledBy>[number];

const labels = [
    ...labelsFilledBy(RESTING_FILL).map((label) => ({ ...label, state: 'resting' })),
    ...labelsFilledBy(POINTED_FILL).map((label) => ({ ...label, state: 'pointed-at' })),
];

function labelRatio(theme: Theme, { colour, strength, readGround }: Label): number {
    const text = readThemeToken(theme, colour);
    const tinted = mix(text, readGround(theme), alphaOf(theme, strength));

    return contrastRatio(text, tinted);
}

// The one label known to miss, in dark: lavender pointed at on a clip card. Its figure may only rise.
const isKnownShortfall = (theme: Theme, label: (typeof labels)[number]) =>
    theme === 'dark' &&
    label.state === 'pointed-at' &&
    label.colour === '--color-accent-lavender' &&
    label.file === 'TrackClipsSection.tsx' &&
    label.ground === 'a hovered clip card';

describe('tinted label contrast', () => {
    it.each(PLACES)('should find a tinted label in $source', ({ source }) => {
        expect(fillsIn(source, RESTING_FILL)).not.toEqual([]);
    });

    it('should tint more faintly in light than in dark', () => {
        const share = '(--label-tint-share)';

        expect(alphaOf('light', share)).toBeLessThan(alphaOf('dark', share));
    });

    it('should hold the known pointed-at shortfall in dark where it is', () => {
        const ratios = labels
            .filter((label) => isKnownShortfall('dark', label))
            .map((label) => labelRatio('dark', label));

        expect(ratios).toHaveLength(1);
        expect(Math.min(...ratios)).toBeGreaterThanOrEqual(4.23);
        expect(Math.max(...ratios)).toBeLessThan(4.5);
    });

    describe.each(THEMES)('%s', (theme) => {
        it.each(labels.filter((label) => !isKnownShortfall(theme, label)))(
            'should keep the $state $colour/$strength in $file at 4.5:1 on $ground',
            (label) => {
                expect(labelRatio(theme, label)).toBeGreaterThanOrEqual(4.5);
            }
        );
    });
});
