import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PAD_COLORS } from '#/utils/UI/padColors';

import {
    contrastRatio,
    mix,
    mixInOklab,
    readThemeToken,
    THEMES,
    withLightnessAndChroma,
    type Theme,
} from '../testing/themeTokens';

const stylesheet = readFileSync(resolve(process.cwd(), 'src/styles/main.css'), 'utf8').replaceAll(/\s+/gu, ' ');

/** The strength of a pad's resting light, read from its source: a spec out here may not import a module's internals. */
function restingLight(): number {
    const source = readFileSync(
        resolve(process.cwd(), 'src/modules/Toaster/presentations/components/padLight.ts'),
        'utf8'
    );
    const value = /export const PAD_LIGHT_REST = ([\d.]+);/u.exec(source)?.[1];
    if (value === undefined) {
        throw new Error('padLight.ts declares no PAD_LIGHT_REST');
    }
    return Number(value);
}

const PAD_LIGHT_REST = restingLight();

// The mixes the arithmetic below repeats. A changed one would leave these cases measuring a colour nobody sees.
const DECLARED = [
    '--pad-light: oklch(from var(--pad) var(--pad-light-lightness) var(--pad-light-chroma) h);',
    '--element-line: var(--pad-light);',
    '--element-glow: color-mix(in srgb, var(--pad-light) var(--pad-glow-share), transparent);',
    '--element-line: color-mix(in srgb, var(--pad-light) var(--pad-rest-line-share), transparent);',
    '--element-glow: color-mix(in srgb, var(--pad-light) var(--pad-rest-glow-share), transparent);',
];

/* Where text sits on the shortest pad the grid allows: its face, as the share of the way from the top colour to the
 * bottom one, and the share of the glow's middle strength that reaches it. The element's lines stop between the two
 * rows of text, so none lies under a letter. */
const ROWS = {
    firstLine: { depth: 0, reach: 0 },
    secondLine: { depth: 0.37, reach: 0.36 },
    foot: { depth: 1, reach: 0.45 },
};
const WEAK_HIT = 0.3;

function share(theme: Theme, token: string): number {
    return Number(readThemeToken(theme, token).replace('%', '')) / 100;
}

function padLight(theme: Theme, pad: string): string {
    const lightness = Number(readThemeToken(theme, '--pad-light-lightness'));
    return withLightnessAndChroma(pad, lightness, Number(readThemeToken(theme, '--pad-light-chroma')));
}

function faces(theme: Theme): [string, string] {
    return [readThemeToken(theme, '--pad-face-top'), readThemeToken(theme, '--pad-face-bottom')];
}

type Spot = {
    face: string;
    /** How much of the glow's middle strength reaches the spot. */
    reach: number;
    onLine: boolean;
    /** The hit light's opacity. */
    heat: number;
};

/** One spot of a pad: its face, the still light over it, and the hit light on top. */
function seen(theme: Theme, pad: string, { face, reach, onLine, heat }: Spot): string {
    const light = padLight(theme, pad);
    let colour = mix(light, face, share(theme, '--pad-rest-glow-share') * reach);
    if (onLine) {
        colour = mix(light, colour, share(theme, '--pad-rest-line-share'));
    }
    const layer = onLine ? 1 : share(theme, '--pad-glow-share') * reach;
    return mix(light, colour, heat * layer);
}

function line(theme: Theme, pad: string, heat: number): string {
    const [top, bottom] = faces(theme);
    return seen(theme, pad, { face: mix(top, bottom, 0.5), reach: 1, onLine: true, heat });
}

/** What lies under a row of text while the hit light is at `heat`. */
function ground(theme: Theme, pad: string, row: keyof typeof ROWS, heat: number): string {
    const [top, bottom] = faces(theme);
    const { depth, reach } = ROWS[row];
    return seen(theme, pad, { face: mix(bottom, top, depth), reach, onLine: false, heat });
}

/** `--pad-text` as `pad-tint` derives it. */
function padText(theme: Theme, pad: string): string {
    const ink = readThemeToken(theme, '--pad-line-ink');
    const padLine = mixInOklab(pad, ink, share(theme, '--pad-line-share'));
    return mixInOklab(padLine, ink, share(theme, '--pad-text-share'));
}

type Text = { colour: (theme: Theme, pad: string) => string; rows: (keyof typeof ROWS)[] };

// Tertiary text is the choke group, the engine and "Mute": never a name's second line.
const TEXTS: [string, Text][] = [
    ['tertiary', { colour: (theme) => readThemeToken(theme, '--color-text-tertiary'), rows: ['firstLine', 'foot'] }],
    [
        'secondary',
        { colour: (theme) => readThemeToken(theme, '--color-text-secondary'), rows: ['firstLine', 'secondLine'] },
    ],
    [
        'primary',
        { colour: (theme) => readThemeToken(theme, '--color-text-primary'), rows: ['firstLine', 'secondLine'] },
    ],
    ['pad-coloured', { colour: padText, rows: ['firstLine', 'secondLine', 'foot'] }],
];

const STATES: [string, number][] = [
    ['at rest', PAD_LIGHT_REST],
    ['under a full hit', 1],
];

function spread(hex: string): number {
    const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
    return Math.max(...channels) - Math.min(...channels);
}

/** Rises with luminance, so two colours can be ordered by brightness. */
function brightness(hex: string): number {
    return contrastRatio(hex, '#000000');
}

describe.each(THEMES)('%s Toaster pad light', (theme) => {
    it('is mixed the way these cases repeat it', () => {
        for (const declaration of DECLARED) {
            expect(stylesheet).toContain(declaration);
        }
    });

    describe.each(TEXTS)('%s text', (_name, { colour, rows }) => {
        it.each(STATES)('reads at 4.5:1 or better on a pad of every colour %s', (_state, heat) => {
            for (const pad of PAD_COLORS) {
                const text = colour(theme, pad);
                const ratios = rows.map((row) => contrastRatio(text, ground(theme, pad, row, heat)));
                expect(Math.min(...ratios), pad).toBeGreaterThanOrEqual(4.5);
            }
        });
    });

    it("shows every pad's colour in its resting lines", () => {
        const least = theme === 'dark' ? 15 : 20;
        for (const pad of PAD_COLORS) {
            expect(spread(line(theme, pad, PAD_LIGHT_REST)), pad).toBeGreaterThanOrEqual(least);
        }
    });

    it('sets even a weak hit clearly apart from rest', () => {
        for (const pad of PAD_COLORS) {
            const rest = line(theme, pad, PAD_LIGHT_REST);
            const weak = line(theme, pad, WEAK_HIT);
            const heading = Math.sign(brightness(weak) - brightness(rest));
            expect(heading, pad).toBe(theme === 'dark' ? 1 : -1);
            expect(contrastRatio(weak, rest), pad).toBeGreaterThanOrEqual(1.15);
        }
    });
});
