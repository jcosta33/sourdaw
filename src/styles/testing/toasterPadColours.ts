/**
 * What a Toaster pad paints, repeated in numbers for the specs that measure it: the face, the resting light over
 * it and the hit light on top. `DECLARED_PAD_PAINT` pins the source of every mix and measure repeated here.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { readStylesheet } from './readStylesheet';
import { mix, mixInOklab, readThemeToken, withLightnessAndChroma, type Theme } from './themeTokens';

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

export const PAD_LIGHT_REST = restingLight();

/** As `main.css` declares them, whitespace collapsed. */
export const DECLARED_PAD_PAINT = [
    '--pad-light: oklch(from var(--pad) var(--pad-light-lightness) var(--pad-light-chroma) h);',
    '--element-line: var(--pad-light);',
    '--element-glow: color-mix(in srgb, var(--pad-light) var(--pad-glow-share), transparent);',
    '--element-line: color-mix(in srgb, var(--pad-light) var(--pad-rest-line-share), transparent);',
    '--element-glow: color-mix(in srgb, var(--pad-light) var(--pad-rest-glow-share), transparent);',
    // Where the lines lie and how far the glow spreads decide what is under a row of text and at an edge.
    'repeating-linear-gradient(180deg, var(--element-line) 0 1px, transparent 1px 7px) 0 43px / 100% 29px no-repeat',
    'radial-gradient(ellipse 80% 42% at 50% 60%, var(--element-glow), transparent 80%)',
];

/* Where text sits on the shortest pad the grid allows: its face, as the share of the way from the top colour to the
 * bottom one, and the share of the glow's middle strength that reaches it. The element's lines stop between the two
 * rows of text, so none lies under a letter. */
export const PAD_ROWS = {
    firstLine: { depth: 0, reach: 0 },
    secondLine: { depth: 0.37, reach: 0.36 },
    foot: { depth: 1, reach: 0.45 },
};

export type PadRow = keyof typeof PAD_ROWS;

/** The rows each kind of text sits on. Tertiary is the choke group, the engine and "Mute": never a second line. */
export const PAD_TEXT_ROWS = {
    '--color-text-primary': ['firstLine', 'secondLine'],
    '--color-text-secondary': ['firstLine', 'secondLine'],
    '--color-text-tertiary': ['firstLine', 'foot'],
    'pad-coloured': ['firstLine', 'secondLine', 'foot'],
} satisfies Record<string, PadRow[]>;

/** How much of the glow's middle strength reaches a pad's side, `depth` of the way down the pad. */
function reachAtSide(depth: number): number {
    // The declared ellipse: radii 80% by 42% around the point 60% down, clear at 80% of the radius.
    return Math.max(0, 1 - Math.hypot(0.5 / 0.8, (depth - 0.6) / 0.42) / 0.8);
}

/** Heights down a pad's side, each with the face colour and the glow that meet there. */
export function padSide(theme: Theme): { face: string; reach: number }[] {
    const [top, bottom] = padFaces(theme);
    return Array.from({ length: 101 }, (_, step) => ({
        face: mix(bottom, top, step / 100),
        reach: reachAtSide(step / 100),
    }));
}

export function padShare(theme: Theme, token: string): number {
    return Number(readThemeToken(theme, token).replace('%', '')) / 100;
}

export function padFaces(theme: Theme): [string, string] {
    return [readThemeToken(theme, '--pad-face-top'), readThemeToken(theme, '--pad-face-bottom')];
}

function padLight(theme: Theme, pad: string): string {
    const lightness = Number(readThemeToken(theme, '--pad-light-lightness'));
    return withLightnessAndChroma(pad, lightness, Number(readThemeToken(theme, '--pad-light-chroma')));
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
export function seenOnPad(theme: Theme, pad: string, { face, reach, onLine, heat }: Spot): string {
    const light = padLight(theme, pad);
    let colour = mix(light, face, padShare(theme, '--pad-rest-glow-share') * reach);
    if (onLine) {
        colour = mix(light, colour, padShare(theme, '--pad-rest-line-share'));
    }
    const layer = onLine ? 1 : padShare(theme, '--pad-glow-share') * reach;
    return mix(light, colour, heat * layer);
}

/** What lies under a row of text while the hit light is at `heat`. */
export function padRowGround(theme: Theme, pad: string, row: PadRow, heat: number): string {
    const [top, bottom] = padFaces(theme);
    const { depth, reach } = PAD_ROWS[row];
    return seenOnPad(theme, pad, { face: mix(bottom, top, depth), reach, onLine: false, heat });
}

const stylesheet = readStylesheet('src/styles/main.css');
const padTint = /@utility pad-tint \{([^}]*)\}/u.exec(stylesheet)?.[1] ?? '';

/** `--pad-edge` and `--pad-text` as `pad-tint` declares them. */
export function padTintColour(theme: Theme, pad: string, name: '--pad-edge' | '--pad-text'): string {
    const declared = {
        '--pad-edge': ['--pad-edge-share', '--pad-face-bottom'],
        '--pad-text': ['--pad-text-share', '--pad-line-ink'],
    }[name];
    const [shareToken = '', groundToken = ''] = declared;
    const rule = `${name}: color-mix(in oklab, var(--pad-line) var(${shareToken}), var(${groundToken}));`;
    if (!padTint.includes(rule)) {
        throw new Error(`main.css has no readable ${name} mix`);
    }
    const ink = readThemeToken(theme, '--pad-line-ink');
    const line = mixInOklab(pad, ink, padShare(theme, '--pad-line-share'));
    return mixInOklab(line, readThemeToken(theme, groundToken), padShare(theme, shareToken));
}
