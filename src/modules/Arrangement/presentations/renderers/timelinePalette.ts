/** The colours both timeline renderers draw with, resolved from the theme tokens. */

import { resolveToken } from '#/utils/UI/resolveToken';
import {
    clampRgba,
    liftSignalColor,
    mixOklab,
    parseCssColor,
    scaleChroma,
    scaleLightness,
    separationOklab,
    type Rgba,
} from '#/utils/UI/signalInk';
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
    bodyTopGround: '--color-clip-body-top-ground',
    bodyBottomGround: '--color-clip-body-bottom-ground',
    noteGround: '--color-clip-note-ground',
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

/** `lifted` mixes clips from the signal colour; anything else mixes them from the stored colour. */
const CLIP_SOURCE_PROPERTY = '--timeline-clip-source';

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
const UNPARSABLE_CLIP_COLOUR: Rgba = [0.4, 0.4, 0.4, 1];
const NAME_CONTRAST = 4.5;
/** The least contrast of a note against its clip's body. */
const NOTE_CONTRAST = 3;
/** The least OKLab distance, times 100, that sets a clip body apart from its lane. */
const LANE_SEPARATION = 5;
/** Halvings that find a colour to well under one 8-bit step. */
const SEARCH_STEPS = 16;

function cssOf([red, green, blue, alpha]: Rgba): string {
    const channels = `${Math.round(red * 255)}, ${Math.round(green * 255)}, ${Math.round(blue * 255)}`;
    return alpha < 1 ? `rgba(${channels}, ${alpha})` : `rgb(${channels})`;
}

function inkOf(rgba: Rgba): TimelineInk {
    const drawn = clampRgba(rgba);
    return { css: cssOf(drawn), rgba: drawn };
}

function tokenInk(value: string): TimelineInk {
    return { css: value, rgba: clampRgba(parseCssColor(value) ?? [0.5, 0.5, 0.5, 1]) };
}

function luminance(color: Rgba): number {
    const linear = (value: number) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    const [red, green, blue] = clampRgba(color);
    return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
}

function contrast(first: Rgba, second: Rgba): number {
    const [one, other] = [luminance(first), luminance(second)];
    return (Math.max(one, other) + 0.05) / (Math.min(one, other) + 0.05);
}

/** The largest amount from 0 to 1 that `holds`, given that it holds at 0 and not at 1. */
function largestThatHolds(holds: (amount: number) => boolean): number {
    let good = 0;
    let bad = 1;
    for (let step = 0; step < SEARCH_STEPS; step++) {
        const amount = (good + bad) / 2;
        if (holds(amount)) {
            good = amount;
        } else {
            bad = amount;
        }
    }
    return good;
}

/**
 * The colour a clip body is mixed from: the colour itself, unless the name could not be read on the
 * body or the body would be lost in the lane. Then it is darkened or lightened only as far as that
 * takes.
 */
function bodySource(
    color: Rgba,
    weights: { top: number; bottom: number },
    tokens: Record<TokenName, TimelineInk>
): Rgba {
    const bodies = (source: Rgba): [Rgba, Rgba] => [
        clampRgba(mixOklab(source, weights.top, tokens.bodyTopGround.rgba)),
        clampRgba(mixOklab(source, weights.bottom, tokens.bodyBottomGround.rgba)),
    ];
    const reads = (source: Rgba): boolean =>
        bodies(source).every((body) => contrast(tokens.clipName.rgba, body) >= NAME_CONTRAST);
    const stands = (source: Rgba): boolean =>
        bodies(source).every((body) => separationOklab(body, tokens.lane.rgba) >= LANE_SEPARATION);

    if (!reads(color)) {
        return scaleLightness(
            color,
            largestThatHolds((factor) => reads(scaleLightness(color, factor)))
        );
    }
    if (!stands(color)) {
        const towardsName = (share: number): Rgba => mixOklab(color, share, tokens.clipName.rgba);
        return towardsName(largestThatHolds((share) => stands(towardsName(share))));
    }
    return color;
}

/**
 * The note colour of a clip mixed from its stored colour: the mix itself, unless a near-black colour
 * leaves it under 3:1 on the body. Then it is moved towards the note ground only as far as that takes.
 */
function readableNotes(content: Rgba, bodies: Rgba[], noteGround: Rgba): Rgba {
    const reads = (ink: Rgba): boolean => bodies.every((body) => contrast(ink, body) >= NOTE_CONTRAST);
    if (reads(content)) {
        return content;
    }
    const towardsGround = (share: number): Rgba => mixOklab(content, share, noteGround);
    return towardsGround(largestThatHolds((share) => reads(towardsGround(share))));
}

function createClipInkCache(tokens: Record<TokenName, TimelineInk>, liftsColour: boolean): TimelinePalette['clipInk'] {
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
        // A lifted colour is clamped before it is mixed; a stored one is mixed whole, as color-mix does.
        const parsed = liftsColour
            ? clampRgba(parseCssColor(liftSignalColor(color)) ?? UNPARSABLE_CLIP_COLOUR)
            : (parseCssColor(color) ?? UNPARSABLE_CLIP_COLOUR);
        const source = scaleChroma(parsed, weights.chroma);
        const body = liftsColour ? source : bodySource(source, weights, tokens);
        const bodyTop = inkOf(mixOklab(body, weights.top, tokens.bodyTopGround.rgba));
        const bodyBottom = inkOf(mixOklab(body, weights.bottom, tokens.bodyBottomGround.rgba));
        const mixed = mixOklab(source, CONTENT_WEIGHT, tokens.noteGround.rgba);
        const content = liftsColour
            ? mixed
            : readableNotes(mixed, [bodyTop.rgba, bodyBottom.rgba], tokens.noteGround.rgba);
        const ink: ClipInk = {
            bodyTop,
            bodyBottom,
            edge: inkOf(mixOklab(source, EDGE_WEIGHT, tokens.clipEdge.rgba)),
            content: inkOf(content),
        };
        if (cache.size >= MAX_CACHED_CLIP_COLOURS) {
            cache.clear();
        }
        cache.set(color, ink);
        return ink;
    };
}

function createPalette(values: readonly string[], clipSource: string): TimelinePalette {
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
        clipInk: createClipInkCache(tokens, clipSource === 'lifted'),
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
let lastClipSource = '';
let lastPalette: TimelinePalette | null = null;

function readToken(name: TokenName): string {
    return resolveToken(TOKEN_PROPERTIES[name], UNSTYLED_TOKEN_COLOR);
}

/** The current palette. The same object comes back until a token changes, so a steady frame allocates nothing. */
export function readTimelinePalette(): TimelinePalette {
    const clipSource = resolveToken(CLIP_SOURCE_PROPERTY, '');
    let changed = lastPalette === null || clipSource !== lastClipSource;
    for (let index = 0; index < TOKEN_NAMES.length && !changed; index++) {
        changed = readToken(TOKEN_NAMES[index]!) !== lastValues[index];
    }
    if (changed || !lastPalette) {
        lastValues = TOKEN_NAMES.map(readToken);
        lastClipSource = clipSource;
        lastPalette = createPalette(lastValues, clipSource);
    }
    return lastPalette;
}
