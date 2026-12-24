/** The colours both timeline renderers draw with, resolved from the theme tokens. */

import { resolveToken } from '#/utils/UI/resolveToken';
import { liftSignalColor, mixOklab, parseCssColor, scaleChroma, type Rgba } from '#/utils/UI/signalInk';
import { UNSTYLED_TOKEN_COLOR } from '#/utils/UI/unstyledTokenColor';

/** One colour in both forms: CSS for Canvas 2D and text, channels for the GPU. */
export type TimelineInk = { css: string; rgba: Rgba };

export type ClipInkVariant = 'rest' | 'selected' | 'muted' | 'mutedSelected';

export type ClipInk = {
    bodyTop: TimelineInk;
    bodyBottom: TimelineInk;
    edge: TimelineInk;
    content: TimelineInk;
};

const TOKEN_PROPERTIES = {
    lane: '--color-bg-well',
    folderRow: '--color-bg-tray',
    folderLane: '--color-timeline-folder-lane',
    gridBar: '--color-timeline-grid-bar',
    gridBeat: '--color-timeline-grid-beat',
    rowLine: '--color-timeline-row-line',
    lit: '--color-lit',
    bodyTopGround: '--surface-plate-top',
    bodyBottomGround: '--surface-base',
    clipEdge: '--color-clip-edge',
    clipName: '--color-clip-name',
    playhead: '--color-playhead',
    playheadGlow: '--color-playhead-glow',
    textPrimary: '--color-text-primary',
    textSecondary: '--color-text-secondary',
    textTertiary: '--color-text-tertiary',
    selection: '--color-state-selection',
    ghost: '--color-accent-lavender',
    linked: '--color-accent-cyan',
    comp: '--color-state-play',
} as const;

type TokenName = keyof typeof TOKEN_PROPERTIES;

const TOKEN_NAMES = Object.keys(TOKEN_PROPERTIES) as TokenName[];

export type TimelinePalette = Record<TokenName, TimelineInk> & {
    clipInk: (color: string, variant: ClipInkVariant) => ClipInk;
    /** Clip name ink; muting a clip or its track fades the name. */
    clipNameInk: (clipMuted: boolean, trackMuted: boolean) => TimelineInk;
};

const BODY_WEIGHTS: Record<ClipInkVariant, { top: number; bottom: number; chroma: number }> = {
    rest: { top: 0.4, bottom: 0.27, chroma: 1 },
    selected: { top: 0.52, bottom: 0.38, chroma: 1 },
    muted: { top: 0.4, bottom: 0.27, chroma: 0.4 },
    mutedSelected: { top: 0.52, bottom: 0.38, chroma: 0.4 },
};
const EDGE_WEIGHT = 0.7;
const CONTENT_WEIGHT = 0.52;
const MUTED_CLIP_NAME_ALPHA = 0.6;
const MUTED_TRACK_ALPHA = 0.6;
const MAX_CACHED_CLIP_COLOURS = 256;

function cssOf([red, green, blue, alpha]: Rgba): string {
    const channels = `${Math.round(red * 255)}, ${Math.round(green * 255)}, ${Math.round(blue * 255)}`;
    return alpha < 1 ? `rgba(${channels}, ${alpha})` : `rgb(${channels})`;
}

function inkOf(rgba: Rgba): TimelineInk {
    return { css: cssOf(rgba), rgba };
}

function tokenInk(value: string): TimelineInk {
    return { css: value, rgba: parseCssColor(value) ?? [0.5, 0.5, 0.5, 1] };
}

function createClipInkCache(tokens: Record<TokenName, TimelineInk>): TimelinePalette['clipInk'] {
    const caches: Record<ClipInkVariant, Map<string, ClipInk>> = {
        rest: new Map(),
        selected: new Map(),
        muted: new Map(),
        mutedSelected: new Map(),
    };
    return (color, variant) => {
        const cache = caches[variant];
        const cached = cache.get(color);
        if (cached) {
            return cached;
        }
        const weights = BODY_WEIGHTS[variant];
        const lifted = scaleChroma(parseCssColor(liftSignalColor(color)) ?? [0.4, 0.4, 0.4, 1], weights.chroma);
        const ink: ClipInk = {
            bodyTop: inkOf(mixOklab(lifted, weights.top, tokens.bodyTopGround.rgba)),
            bodyBottom: inkOf(mixOklab(lifted, weights.bottom, tokens.bodyBottomGround.rgba)),
            edge: inkOf(mixOklab(lifted, EDGE_WEIGHT, tokens.clipEdge.rgba)),
            content: inkOf(mixOklab(lifted, CONTENT_WEIGHT, tokens.textPrimary.rgba)),
        };
        if (cache.size >= MAX_CACHED_CLIP_COLOURS) {
            cache.clear();
        }
        cache.set(color, ink);
        return ink;
    };
}

function createPalette(values: readonly string[]): TimelinePalette {
    const tokens = Object.fromEntries(TOKEN_NAMES.map((name, index) => [name, tokenInk(values[index]!)])) as Record<
        TokenName,
        TimelineInk
    >;
    const [red, green, blue] = tokens.clipName.rgba;
    const faded = (alpha: number): TimelineInk => inkOf([red, green, blue, alpha]);
    const nameInks = {
        rest: tokens.clipName,
        clipMuted: faded(MUTED_CLIP_NAME_ALPHA),
        trackMuted: faded(MUTED_TRACK_ALPHA),
        bothMuted: faded(MUTED_CLIP_NAME_ALPHA * MUTED_TRACK_ALPHA),
    };
    return {
        ...tokens,
        clipInk: createClipInkCache(tokens),
        clipNameInk(clipMuted, trackMuted) {
            if (clipMuted && trackMuted) {
                return nameInks.bothMuted;
            }
            if (clipMuted) {
                return nameInks.clipMuted;
            }
            return trackMuted ? nameInks.trackMuted : nameInks.rest;
        },
    };
}

let lastValues: string[] = [];
let lastPalette: TimelinePalette | null = null;

function readToken(name: TokenName): string {
    return resolveToken(TOKEN_PROPERTIES[name], UNSTYLED_TOKEN_COLOR);
}

/** The current palette. The same object comes back until a token changes, so a steady frame allocates nothing. */
export function readTimelinePalette(): TimelinePalette {
    let changed = lastPalette === null;
    for (let index = 0; index < TOKEN_NAMES.length && !changed; index++) {
        changed = readToken(TOKEN_NAMES[index]!) !== lastValues[index];
    }
    if (changed || !lastPalette) {
        lastValues = TOKEN_NAMES.map(readToken);
        lastPalette = createPalette(lastValues);
    }
    return lastPalette;
}
