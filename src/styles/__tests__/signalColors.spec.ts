import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PAD_COLORS } from '#/utils/UI/padColors';

import { readStylesheet } from '../testing/readStylesheet';
import { surfaceBackdrops } from '../testing/surfaceBackdrops';
import {
    colorDistance,
    contrastRatio,
    mix,
    mixInOklab,
    readThemeToken,
    THEMES,
    type Theme,
} from '../testing/themeTokens';
import { PAD_LIGHT_REST, padFaces, padRowGround, padTintColour } from '../testing/toasterPadColours';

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

    it('keeps warning text readable on the deep backdrop and apart from recording', () => {
        const warning = token('--color-state-warning');

        expect(contrastRatio(warning, token('--surface-deep'))).toBeGreaterThanOrEqual(4.5);
        expect(colorDistance(warning, token('--color-state-record'))).toBeGreaterThanOrEqual(8);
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

const FIXED_PALETTE_TOKENS = [
    'red-400',
    'blue-400',
    'amber-500',
    'cyan-500',
    'emerald-400',
    'emerald-500',
    'indigo-400',
    'purple-400',
].map((hue) => `--color-${hue}`);

describe('light fixed palette colours', () => {
    it.each(FIXED_PALETTE_TOKENS)('keeps %s at 3:1 or better on a well', (token) => {
        const well = readThemeToken('light', '--color-surface-well');

        expect(contrastRatio(readThemeToken('light', token), well)).toBeGreaterThanOrEqual(3);
    });
});

/** A chosen pad's edge: its line colour faded toward the pad's lower face, as the shipped rule names it. */
function chosenPadEdge(theme: Theme, pad: string): string {
    return padTintColour(theme, pad, '--pad-edge');
}

/** One end of a pad's face, which every pad colour shares. */
function padFace(theme: Theme, end: 'face-top' | 'face-bottom'): string {
    return readThemeToken(theme, `--pad-${end}`);
}

describe.each(THEMES)('%s chosen pad edge', (theme) => {
    it.each(['face-top', 'face-bottom'] as const)("keeps at 3:1 or better against the pad's %s", (end) => {
        for (const pad of PAD_COLORS) {
            const ratio = contrastRatio(chosenPadEdge(theme, pad), padFace(theme, end));
            expect(ratio, `${pad} ${end}`).toBeGreaterThanOrEqual(3);
        }
    });

    // The edge alone shows which pad is chosen, so it keeps 3:1 and no more.
    it('fades its weakest edge no further than it needs', () => {
        const weakest = Math.min(
            ...PAD_COLORS.flatMap((pad) =>
                padFaces(theme).map((face) => contrastRatio(chosenPadEdge(theme, pad), face))
            )
        );

        expect(weakest).toBeLessThan(3.1);
    });
});

/** A pad's line colour, mixed as the shipped `pad-tint` rule names it. */
function padLine(theme: Theme, pad: string): string {
    const stylesheet = readStylesheet('src/styles/main.css');
    const block = /@utility pad-tint \{([^}]*)\}/u.exec(stylesheet)?.[1] ?? '';
    const mixRule = /--pad-line:\s*color-mix\(in oklab, var\(--pad\) var\((--[\w-]+)\), var\((--[\w-]+)\)\);/u.exec(
        block
    );
    const [, shareToken, groundToken] = mixRule ?? [];
    if (shareToken === undefined || groundToken === undefined) {
        throw new Error('main.css has no readable --pad-line mix');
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

const readSource = (path: string): string => readFileSync(resolve(process.cwd(), path), 'utf8');

const TOASTER_PAD_KNOBS = readSource('src/modules/Toaster/presentations/views/toaster/padKnobs.tsx');

/** The strength of the wash a struck Crumbs pad draws in its line colour. */
function crumbsFlashAlpha(): number {
    const source = readSource('src/modules/Crumbs/presentations/components/PadGrid.tsx');
    const percent = /\bopacity-(\d+)\b[^"]*"\s+style=\{\{ backgroundColor: 'var\(--pad-line\)' \}\}/u.exec(source)?.[1];
    if (percent === undefined) {
        throw new Error('PadGrid.tsx declares no flash opacity');
    }
    return Number(percent) / 100;
}

const CRUMBS_FLASH_ALPHA = crumbsFlashAlpha();

describe.each(THEMES)('%s pad colours', (theme) => {
    it.each(padGrounds)('keeps the line of every pad colour at 3:1 or better on %s', (ground) => {
        for (const pad of PAD_COLORS) {
            const ratio = contrastRatio(padLine(theme, pad), readThemeToken(theme, ground));
            expect(ratio, `${pad} on ${ground}`).toBeGreaterThanOrEqual(3);
        }
    });

    // A resting pad is its face with the still light over it: the bare face at each end, and under the rows of text
    // nearest that end.
    it.each([
        ['face-top', ['firstLine']],
        ['face-bottom', ['secondLine', 'foot']],
    ] as const)('keeps the text of a resting pad at 4.5:1 or better on %s', (end, rows) => {
        const text = readThemeToken(theme, '--color-text-primary');
        for (const pad of PAD_COLORS) {
            const lit = rows.map((row) => padRowGround(theme, pad, row, PAD_LIGHT_REST));
            for (const ground of [padFace(theme, end), ...lit]) {
                expect(contrastRatio(text, ground), `${pad} ${end}`).toBeGreaterThanOrEqual(4.5);
            }
        }
    });

    it("keeps the selected pad's name at 4.5:1 or better on the device window's sheet", () => {
        const nameClass = /<h2\s+className="([^"]*)"/u.exec(TOASTER_PAD_KNOBS)?.[1];
        expect(nameClass?.split(' ').filter((name) => name.startsWith('text-'))).toEqual([
            'text-xs',
            'text-(--pad-text)',
        ]);

        for (const pad of PAD_COLORS) {
            const text = padTintColour(theme, pad, '--pad-text');
            for (const sheet of surfaceBackdrops(theme, 'daw-floating-surface')) {
                expect(contrastRatio(text, sheet), `${pad} on ${sheet}`).toBeGreaterThanOrEqual(4.5);
            }
        }
    });

    it('keeps the name of a struck Crumbs pad at 4.5:1 or better under its flash', () => {
        const text = readThemeToken(theme, '--color-text-primary');
        const ground = readThemeToken(theme, '--color-bg-panelInset');
        for (const pad of PAD_COLORS) {
            const flash = mix(padLine(theme, pad), ground, CRUMBS_FLASH_ALPHA);
            expect(contrastRatio(text, flash), `${pad} flash`).toBeGreaterThanOrEqual(4.5);
        }
    });
});
