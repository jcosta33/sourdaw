import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PAD_COLORS } from '#/utils/UI/padColors';

import {
    colorDistance,
    contrastRatio,
    mix,
    mixInOklab,
    readThemeToken,
    THEMES,
    type Theme,
} from '../testing/themeTokens';

const signals = ['record', 'clip', 'solo', 'mute', 'play', 'selection'].map((name) => `--color-state-${name}`);

// Brass is the fill of the primary action: distance keeps it apart from the signals, its own text is
// measured on it, and it owes no contrast to a surface.
const distinctColours = ['--color-primary', ...signals];

const distinctPairs: [string, string][] = [
    ...distinctColours.flatMap((first, index) =>
        distinctColours.slice(index + 1).map((second): [string, string] => [first, second])
    ),
    ['--color-state-solo', '--color-lit'],
    ['--color-state-mute', '--color-lit'],
];

const surfaces = ['deep', 'base', 'default', 'plate-top', 'raised', 'overlay', 'dialog'].map(
    (name) => `--surface-${name}`
);
const wells = ['tray', 'well', 'recess', 'panelInset'].map((name) => `--color-bg-${name}`);

const LIT_TINT_ALPHA = 0.15;

describe.each(THEMES)('%s signal colours', (theme) => {
    const token = (name: string): string => readThemeToken(theme, name);

    it.each(distinctPairs)('keeps %s and %s at least 8 apart in OKLab', (first, second) => {
        expect(colorDistance(token(first), token(second))).toBeGreaterThanOrEqual(8);
    });

    it.each(signals)('keeps %s at 4.5:1 or better on the default surface', (signal) => {
        expect(contrastRatio(token(signal), token('--surface-default'))).toBeGreaterThanOrEqual(4.5);
    });

    it('keeps primary-foreground at 4.5:1 or better on --color-primary', () => {
        expect(contrastRatio(token('--color-primary-foreground'), token('--color-primary'))).toBeGreaterThanOrEqual(
            4.5
        );
    });

    it.each([...surfaces, ...wells])('keeps lit text at 4.5:1 or better on %s', (surface) => {
        expect(contrastRatio(token('--color-lit'), token(surface))).toBeGreaterThanOrEqual(4.5);
    });

    it.each(surfaces)('keeps lit text at 4.5:1 or better on its own tint over %s', (surface) => {
        const tint = mix(token('--color-lit'), token(surface), LIT_TINT_ALPHA);
        expect(contrastRatio(token('--color-lit'), tint)).toBeGreaterThanOrEqual(4.5);
    });
});

/** A chosen pad's edge: its line colour faded toward the pad's dark ground, as the shipped rule names it. */
function chosenPadEdge(theme: Theme, pad: string): string {
    const stylesheet = readFileSync(resolve(process.cwd(), 'src/styles/main.css'), 'utf8');
    const block = /@utility pad-tint \{([^}]*)\}/u.exec(stylesheet)?.[1] ?? '';
    const declared =
        '--pad-edge: color-mix(in oklab, var(--pad-line) var(--pad-edge-share), var(--pad-body-bottom-ground));';
    if (!block.includes(declared)) {
        throw new Error('main.css has no readable --pad-edge mix');
    }
    const share = Number(readThemeToken(theme, '--pad-edge-share').replace('%', ''));
    return mixInOklab(padStep(theme, 'line', pad), readThemeToken(theme, '--pad-body-bottom-ground'), share / 100);
}

describe('chosen pad edge', () => {
    it.each(['body-top', 'body-bottom'] as const)(
        "keeps the dark theme's chosen edge at 3:1 or better against the pad's %s",
        (step) => {
            for (const pad of PAD_COLORS) {
                const ratio = contrastRatio(chosenPadEdge('dark', pad), padStep('dark', step, pad));
                expect(ratio, `${pad} ${step}`).toBeGreaterThanOrEqual(3);
            }
        }
    );

    it("fades the dark theme's weakest chosen edge no further than it needs", () => {
        const weakest = Math.min(
            ...PAD_COLORS.map((pad) => contrastRatio(chosenPadEdge('dark', pad), padStep('dark', 'body-top', pad)))
        );

        expect(weakest).toBeLessThan(3.1);
    });

    it("leaves the light theme's chosen edge as the line colour", () => {
        for (const pad of PAD_COLORS) {
            expect(chosenPadEdge('light', pad)).toBe(padStep('light', 'line', pad));
        }
    });
});

/** One step of a pad colour, mixed as the shipped `pad-tint` rule names it. */
function padStep(theme: Theme, step: 'line' | 'body-top' | 'body-bottom', pad: string): string {
    const stylesheet = readFileSync(resolve(process.cwd(), 'src/styles/main.css'), 'utf8');
    const block = /@utility pad-tint \{([^}]*)\}/u.exec(stylesheet)?.[1] ?? '';
    const mixRule = new RegExp(
        String.raw`--pad-${step}:\s*color-mix\(in oklab, var\(--pad\) var\((--[\w-]+)\), var\((--[\w-]+)\)\);`,
        'u'
    ).exec(block);
    const [, shareToken, groundToken] = mixRule ?? [];
    if (shareToken === undefined || groundToken === undefined) {
        throw new Error(`main.css has no readable --pad-${step} mix`);
    }
    const share = /^(\d+)%$/u.exec(readThemeToken(theme, shareToken))?.[1];
    if (share === undefined) {
        throw new Error(`${shareToken} is not a percentage`);
    }
    return mixInOklab(pad, readThemeToken(theme, groundToken), Number(share) / 100);
}

// The well, the inset a Crumbs pad sits on, and the faces a flat key and a raised surface show.
const padGrounds = [
    '--color-bg-well',
    '--color-bg-panelInset',
    '--color-key-bottom',
    '--color-key-hover-bottom',
    '--surface-raised',
];

// The strength of the wash a struck Crumbs pad draws in its line colour.
const CRUMBS_FLASH_ALPHA = 0.4;

describe.each(THEMES)('%s pad colours', (theme) => {
    it.each(padGrounds)('keeps the line of every pad colour at 3:1 or better on %s', (ground) => {
        for (const pad of PAD_COLORS) {
            const ratio = contrastRatio(padStep(theme, 'line', pad), readThemeToken(theme, ground));
            expect(ratio, `${pad} on ${ground}`).toBeGreaterThanOrEqual(3);
        }
    });

    it.each(['body-top', 'body-bottom'] as const)(
        'keeps the text of a resting pad at 4.5:1 or better on %s',
        (step) => {
            const text = readThemeToken(theme, '--color-text-primary');
            for (const pad of PAD_COLORS) {
                const ratio = contrastRatio(text, padStep(theme, step, pad));
                expect(ratio, `${pad} ${step}`).toBeGreaterThanOrEqual(4.5);
            }
        }
    );

    it('keeps the text of a flashing pad at 4.5:1 or better on its line colour', () => {
        const text = readThemeToken(theme, '--color-surface-overlay');
        for (const pad of PAD_COLORS) {
            const ratio = contrastRatio(text, padStep(theme, 'line', pad));
            expect(ratio, `${pad} line`).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('keeps the name of a struck Crumbs pad at 4.5:1 or better under its flash', () => {
        const text = readThemeToken(theme, '--color-text-primary');
        const ground = readThemeToken(theme, '--color-bg-panelInset');
        for (const pad of PAD_COLORS) {
            const flash = mix(padStep(theme, 'line', pad), ground, CRUMBS_FLASH_ALPHA);
            expect(contrastRatio(text, flash), `${pad} flash`).toBeGreaterThanOrEqual(4.5);
        }
    });
});
