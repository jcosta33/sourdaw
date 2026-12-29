/** The colours both timeline renderers draw with, resolved from the theme tokens. */

import { CLIP_COLOR_PRESETS, TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';
import { resolveToken } from '#/utils/UI/resolveToken';
import {
    clampRgba,
    liftSignalColor,
    limitChroma,
    mixOklab,
    parseCssColor,
    scaleChroma,
    scaleLightness,
    separationOklab,
    type Rgba,
} from '#/utils/UI/signalInk';
import { UNSTYLED_TOKEN_COLOR } from '#/utils/UI/unstyledTokenColor';

import { SECTION_COLORS, TRACK_COLOR_PALETTE } from '../../models/ColorPalette';

import {
    type ClipFade,
    clipFade,
    type ClipInkVariant,
    CONTENT_SHARE_BEHIND_TAKE_NAME,
    OVERLAP_BODY_ALPHA,
} from './clipAppearance';
import { COMP_REGION_ALPHA, TAKE_NAME_INK } from './timelineRows';

/** One colour in both forms: CSS for Canvas 2D and text, channels for the GPU. */
export type TimelineInk = { css: string; rgba: Rgba };

export type ClipInk = {
    bodyTop: TimelineInk;
    bodyBottom: TimelineInk;
    /** The line along the clip's top and down an inline note's side. */
    edge: TimelineInk;
    /** A generating clip's pulse and outline. */
    mark: TimelineInk;
    content: TimelineInk;
    /** The ring and handles of a selected clip. */
    ring: TimelineInk;
};

/** A take's box: the fill, see-through, and the outline round it. */
export type TakeInk = { fill: TimelineInk; fillAlpha: number; line: TimelineInk };

const TOKEN_PROPERTIES = {
    lane: '--color-bg-well',
    folderRow: '--color-bg-tray',
    folderLane: '--color-timeline-folder-lane',
    gridBar: '--color-timeline-grid-bar',
    gridBeat: '--color-timeline-grid-beat',
    rowLine: '--color-timeline-row-line',
    /** The ring and handles of a selected clip: the lit light, brought down in the dark theme. */
    lit: '--color-clip-ring',
    /** The lit light itself, which a ring is brought back towards on a bright body. */
    brightLit: '--color-lit',
    clipMark: '--color-clip-mark',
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

/** What a theme chooses besides colours. */
const SETTING_PROPERTIES = {
    /** `lifted` mixes clips from the signal colour; anything else mixes them from the stored colour. */
    clipSource: '--timeline-clip-source',
    /** The most OKLCH chroma a track or clip colour is shown at. The track rows read it too. */
    maxChroma: '--track-color-max-chroma',
    edgeWeight: '--timeline-clip-edge-weight',
    bodyTopWeight: '--timeline-clip-body-top-weight',
    bodyBottomWeight: '--timeline-clip-body-bottom-weight',
    handleAlpha: '--timeline-clip-handle-alpha',
} as const;

type SettingName = keyof typeof SETTING_PROPERTIES;

const SETTING_NAMES = Object.keys(SETTING_PROPERTIES) as SettingName[];

export type TimelinePalette = Record<TokenName, TimelineInk> & {
    /** How strong the handles of a selected clip are. */
    handleAlpha: number;
    clipInk: (color: string, variant: ClipInkVariant) => ClipInk;
    /** Clip name ink; muting a clip or its track fades the name. */
    clipNameInk: (muted: boolean) => TimelineInk;
    /** A take of a track of `trackColor` lying on each ordered stack of `clipStacks`, chosen or not. */
    takeInk: (trackColor: string, clipStacks: readonly (readonly string[])[], chosen: boolean) => TakeInk;
};

/** How much of its colour a clip body keeps at its top and bottom. */
type BodyShares = { top: number; bottom: number };
/** What selecting a clip adds to the theme's resting shares. */
const SELECTED_BODY_STEP: BodyShares = { top: 0.12, bottom: 0.11 };
const MUTED_CHROMA = 0.4;
const CLIP_VARIANTS: readonly ClipInkVariant[] = ['rest', 'selected', 'muted', 'mutedSelected'];
/** The fades a clip of each variant is drawn at: playing or ghost, or muted. */
const VARIANT_FADES: Record<ClipInkVariant, readonly ClipFade[]> = {
    rest: [clipFade({ muted: false, ghost: false }), clipFade({ muted: false, ghost: true })],
    selected: [clipFade({ muted: false, ghost: false }), clipFade({ muted: false, ghost: true })],
    muted: [clipFade({ muted: true, ghost: false })],
    mutedSelected: [clipFade({ muted: true, ghost: false })],
};
const CLIP_MARK_WEIGHT = 0.7;
const CONTENT_WEIGHT = 0.52;
/** How much of the track colour fills a chosen take, and how much of the lane veils another. */
const CHOSEN_TAKE_TINT_ALPHA = 0.65;
const OTHER_TAKE_VEIL_ALPHA = 0.6;
/**
 * A take outline and a muted clip's content are faded to this, and a ring holds it: just over the
 * 3:1 they must keep.
 */
const MARK_CONTRAST = 3.05;
/** What a ring keeps against a clip's top line, where it parts from it at all. */
const EDGE_CONTRAST = 3;
const STOCK_COLOURS = [...TRACK_COLOR_PALETTE, ...SECTION_COLORS, ...TRACK_COLOR_PRESETS, ...CLIP_COLOR_PRESETS];
/** A muted name is faded to this on a bare stock body: over 4.5:1 with thinned content behind it. */
const MUTED_NAME_CONTRAST = 4.85;
/** The colours whose muted bodies, under a light name, are the lightest a clip of any colour can have. */
const LIGHTEST_CLIP_COLOURS = ['#ffffff', '#ffff00', '#00ff00'];
const MAX_CACHED_CLIP_COLOURS = 256;
const UNPARSABLE_CLIP_COLOUR: Rgba = [0.4, 0.4, 0.4, 1];
const WHITE: Rgba = [1, 1, 1, 1];
const BLACK: Rgba = [0, 0, 0, 1];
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
function bodySource(color: Rgba, weights: BodyShares, tokens: Record<TokenName, TimelineInk>): Rgba {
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

/**
 * The ring of a selected clip: the ring token where it reads on every body the clip can be shown
 * with, else brought towards the lit light only as far as that takes. A top line it parts from, it
 * goes on parting from.
 */
function ringInk(
    { bodyTop, bodyBottom, edge }: Pick<ClipInk, 'bodyTop' | 'bodyBottom' | 'edge'>,
    fades: readonly ClipFade[],
    tokens: Record<TokenName, TimelineInk>
): TimelineInk {
    const lane = tokens.lane.rgba;
    const bodies = fades.flatMap((fade) => [bodyTop, bodyBottom].map((paint) => over(paint.rgba, fade.body, lane)));
    const parted = fades
        .map((fade) => over(edge.rgba, fade.body, lane))
        .filter((line) => contrast(tokens.lit.rgba, line) >= EDGE_CONTRAST);
    const reads = (ring: Rgba): boolean =>
        bodies.every((body) => contrast(ring, body) >= MARK_CONTRAST) &&
        parted.every((line) => contrast(ring, line) >= EDGE_CONTRAST);
    return reads(tokens.lit.rgba) ? tokens.lit : inkOf(fadedTo(tokens.brightLit.rgba, tokens.lit.rgba, reads));
}

/** Both ends of a muted clip's body as drawn, over every ground a clip row is filled with. */
function mutedBodies(
    { bodyTop, bodyBottom }: Pick<ClipInk, 'bodyTop' | 'bodyBottom'>,
    { lane, folderRow, folderLane }: Record<TokenName, TimelineInk>
): Rgba[] {
    const { body } = clipFade({ muted: true, ghost: false });
    return [lane, folderRow, folderLane].flatMap((ground) =>
        [bodyTop, bodyBottom].map((paint) => over(paint.rgba, body, ground.rgba))
    );
}

/**
 * The notes and waveform of a muted clip: its content faded towards its body as far as it keeps just
 * over 3:1 on it. The ink carries the whole fade, and the loop marks and fade lines take it too.
 */
function mutedContent(content: Rgba, bodies: readonly Rgba[], towards: Rgba): Rgba {
    return fadedTo(content, towards, (ink) => bodies.every((body) => contrast(ink, body) >= MARK_CONTRAST));
}

/**
 * The name of a muted clip: the name ink as see-through as it can be and still read well on every
 * stock colour's muted body, and at 4.5:1 on the lightest any colour can give. One ink for all
 * colours, as the label pictures are kept by it. It mixes rather than looks up those colours' inks,
 * so that none it needs only here can push the ink of a drawn clip out of the cache.
 */
function mutedNameInk(tokens: Record<TokenName, TimelineInk>, mixClipInk: TimelinePalette['clipInk']): TimelineInk {
    const bodiesOf = (colors: readonly string[]): Rgba[] =>
        colors.flatMap((color) =>
            (['muted', 'mutedSelected'] as const).flatMap((variant) => mutedBodies(mixClipInk(color, variant), tokens))
        );
    const stock = bodiesOf(STOCK_COLOURS);
    const lightest = bodiesOf(LIGHTEST_CLIP_COLOURS);
    const [red, green, blue] = tokens.clipName.rgba;
    const reads = (alpha: number): boolean => {
        const readsAt = (least: number) => (body: Rgba) =>
            contrast(over(tokens.clipName.rgba, alpha, body), body) >= least;
        return stock.every(readsAt(MUTED_NAME_CONTRAST)) && lightest.every(readsAt(NAME_CONTRAST));
    };
    const thinned = largestThatHolds((amount) => reads(1 - amount));
    return inkOf([red, green, blue, 1 - thinned]);
}

type ThemeSettings = {
    liftsColour: boolean;
    maxChroma: number;
    edgeWeight: number;
    bodyShares: BodyShares;
    handleAlpha: number;
};

/**
 * The colour a clip's and a take's inks are mixed from, at the theme's chroma at most. A lifted one
 * is clamped before it is mixed; a stored one is mixed whole, as color-mix does.
 */
function mixedColour(color: string, { liftsColour, maxChroma }: ThemeSettings): Rgba {
    if (liftsColour) {
        const lifted = parseCssColor(liftSignalColor(color)) ?? UNPARSABLE_CLIP_COLOUR;
        return clampRgba(limitChroma(lifted, maxChroma));
    }
    return limitChroma(parseCssColor(color) ?? UNPARSABLE_CLIP_COLOUR, maxChroma);
}

/** Mixes a clip's inks. Every call mixes anew; `createClipInkCache` keeps what the timeline draws. */
function createClipInkMixer(
    tokens: Record<TokenName, TimelineInk>,
    settings: ThemeSettings
): TimelinePalette['clipInk'] {
    const { liftsColour, edgeWeight, bodyShares } = settings;
    const selectedShares: BodyShares = {
        top: Math.min(1, bodyShares.top + SELECTED_BODY_STEP.top),
        bottom: Math.min(1, bodyShares.bottom + SELECTED_BODY_STEP.bottom),
    };
    const bodyWeights: Record<ClipInkVariant, BodyShares & { chroma: number }> = {
        rest: { ...bodyShares, chroma: 1 },
        selected: { ...selectedShares, chroma: 1 },
        muted: { ...bodyShares, chroma: MUTED_CHROMA },
        mutedSelected: { ...selectedShares, chroma: MUTED_CHROMA },
    };
    return (color, variant) => {
        const weights = bodyWeights[variant];
        const source = scaleChroma(mixedColour(color, settings), weights.chroma);
        const body = bodySource(source, weights, tokens);
        const bodyTop = inkOf(mixOklab(body, weights.top, tokens.bodyTopGround.rgba));
        const bodyBottom = inkOf(mixOklab(body, weights.bottom, tokens.bodyBottomGround.rgba));
        // A lifted colour's notes read as mixed; a stored one's may have to be moved.
        let content = mixOklab(source, CONTENT_WEIGHT, tokens.noteGround.rgba);
        if (!liftsColour) {
            content = readableNotes(content, [bodyTop.rgba, bodyBottom.rgba], tokens.noteGround.rgba);
        }
        if (variant === 'muted' || variant === 'mutedSelected') {
            const towards = over(bodyTop.rgba, clipFade({ muted: true, ghost: false }).body, tokens.lane.rgba);
            content = mutedContent(content, mutedBodies({ bodyTop, bodyBottom }, tokens), towards);
        }
        const edge = inkOf(mixOklab(source, edgeWeight, tokens.clipEdge.rgba));
        return {
            bodyTop,
            bodyBottom,
            edge,
            mark: inkOf(mixOklab(source, CLIP_MARK_WEIGHT, tokens.clipMark.rgba)),
            content: inkOf(content),
            ring: ringInk({ bodyTop, bodyBottom, edge }, VARIANT_FADES[variant], tokens),
        };
    };
}

function createClipInkCache(mixClipInk: TimelinePalette['clipInk']): TimelinePalette['clipInk'] {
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
        const ink = mixClipInk(color, variant);
        if (cache.size >= MAX_CACHED_CLIP_COLOURS) {
            cache.clear();
        }
        cache.set(color, ink);
        return ink;
    };
}

/** `ink` at `alpha` over `ground`, as a see-through quad is composited. */
function over(ink: Rgba, alpha: number, ground: Rgba): Rgba {
    const mix = (channel: 0 | 1 | 2): number => ink[channel] * alpha + ground[channel] * (1 - alpha);
    return [mix(0), mix(1), mix(2), 1];
}

/** `ink` if every ground lets it read, faded as far towards `fade` as that allows. */
function fadedTo(ink: Rgba, fade: Rgba, reads: (candidate: Rgba) => boolean): Rgba {
    const towards = (share: number): Rgba => mixOklab(fade, share, ink);
    return towards(largestThatHolds((share) => reads(towards(share))));
}

type TakeSources = {
    tokens: Record<TokenName, TimelineInk>;
    clipInk: TimelinePalette['clipInk'];
    /** A colour as the theme shows it. */
    shownColour: (color: string) => Rgba;
};

/** One clip's body and the content that may lie on it, at the alphas they are drawn. */
type ClipPaint = {
    body: Rgba;
    bodyAlpha: number;
    content: Rgba;
    contentAlphas: readonly number[];
};

/** A clip colour's paints over one ground: its body alone, and each look with its content. */
function clipPaints(color: string, aboveBottom: boolean, thinned: boolean, sources: TakeSources): ClipPaint[] {
    const { clipInk } = sources;
    return CLIP_VARIANTS.flatMap((variant) => {
        const ink = clipInk(color, variant);
        return VARIANT_FADES[variant].flatMap((fade) => {
            const bodyAlpha = fade.body * (aboveBottom ? OVERLAP_BODY_ALPHA : 1);
            const share = thinned ? CONTENT_SHARE_BEHIND_TAKE_NAME : 1;
            const alphas = fade.content === 1 ? [1] : [fade.content, 1];
            return [ink.bodyTop, ink.bodyBottom].map((paint) => ({
                body: paint.rgba,
                bodyAlpha,
                content: ink.content.rgba,
                contentAlphas: alphas.map((alpha) => alpha * share),
            }));
        });
    });
}

/** The grounds a set of paints makes over `grounds`, with its content unless only bodies are asked for. */
function composePaints(grounds: readonly Rgba[], paints: readonly ClipPaint[], bodiesOnly: boolean): Rgba[] {
    return grounds.flatMap((ground) =>
        paints.flatMap((paint) => {
            const body = over(paint.body, paint.bodyAlpha, ground);
            if (bodiesOnly) {
                return [body];
            }
            return [body, ...paint.contentAlphas.map((alpha) => over(paint.content, alpha, body))];
        })
    );
}

/**
 * Every ground one ordered stack of clip colours makes, from the lane up: each clip's body, each
 * look and the content drawn on it. A stack above the lane blends its body at the cover alpha.
 * Thinned grounds, over which a take's name reads, keep only the grounds nearest the name ink.
 */
function stackGrounds(
    stack: readonly string[],
    thinned: boolean,
    sources: TakeSources
): { bodies: readonly Rgba[]; all: readonly Rgba[] } {
    let bodies = [sources.tokens.lane.rgba];
    let all = [sources.tokens.lane.rgba];
    const lightName = hasLightName(sources.tokens);
    stack.forEach((color, index) => {
        const paints = clipPaints(color, index > 0, thinned, sources);
        bodies = composePaints(bodies, paints, true);
        all = composePaints(all, paints, false);
        if (thinned) {
            all = hardestGrounds(all, lightName);
        }
    });
    return stack.length > 0 ? { bodies, all } : { bodies: [], all: [] };
}

/** Whether the name ink is lighter than the lane, as in a dark theme. */
function hasLightName(tokens: Record<TokenName, TimelineInk>): boolean {
    return luminance(tokens[TAKE_NAME_INK].rgba) > luminance(tokens.lane.rgba);
}

/**
 * Only these of `grounds` can be the hardest to read a name on behind a fill. One that is in no
 * channel nearer the name ink than another stays no nearer under a fill and a tint, so it is left
 * out. Which of the rest is worst depends on the fill.
 */
function hardestGrounds(grounds: readonly Rgba[], lightName: boolean): Rgba[] {
    const towardsName = lightName ? 1 : -1;
    const covers = (one: Rgba, other: Rgba): boolean =>
        towardsName * (one[0] - other[0]) >= 0 &&
        towardsName * (one[1] - other[1]) >= 0 &&
        towardsName * (one[2] - other[2]) >= 0;

    let hardest: Rgba[] = [];
    for (const ground of grounds) {
        if (!hardest.some((kept) => covers(kept, ground))) {
            hardest = [...hardest.filter((kept) => !covers(ground, kept)), ground];
        }
    }
    return hardest;
}

/** Every ground a take can lie on over its clip stacks, and the grounds its name reads worst on. */
type TakeGrounds = { bodies: readonly Rgba[]; all: readonly Rgba[]; underName: readonly Rgba[] };

function takeGrounds(stacks: readonly (readonly string[])[], sources: TakeSources): TakeGrounds {
    const bodies: Rgba[] = [];
    const all: Rgba[] = [];
    const names: Rgba[] = [];
    for (const stack of stacks) {
        const full = stackGrounds(stack, false, sources);
        bodies.push(...full.bodies);
        all.push(...full.all);
        names.push(...stackGrounds(stack, true, sources).all);
    }
    return { bodies, all, underName: hardestGrounds(names, hasLightName(sources.tokens)) };
}

/** Moves a fill away from the name ink, darker under a light name and lighter in white under a dark one. */
function fillMover(shown: Rgba, tokens: Record<TokenName, TimelineInk>): (kept: number) => Rgba {
    if (hasLightName(tokens)) {
        return (kept) => clampRgba(scaleLightness(shown, kept));
    }
    return (kept) => clampRgba(mixOklab(shown, kept, WHITE));
}

/** Whether the name ink reads on a chosen fill over every ground. */
function nameReads(grounds: readonly Rgba[], fill: Rgba, tokens: Record<TokenName, TimelineInk>): boolean {
    const name = tokens[TAKE_NAME_INK].rgba;
    return grounds.every((ground) => {
        const behind = over(fill, CHOSEN_TAKE_TINT_ALPHA, ground);
        const tinted = over(tokens.comp.rgba, COMP_REGION_ALPHA, behind);
        return contrast(name, behind) >= NAME_CONTRAST && contrast(name, tinted) >= NAME_CONTRAST;
    });
}

/** The closest fill to the shown colour that keeps the name readable, and the move made to it. */
function nameFill(
    shown: Rgba,
    grounds: readonly Rgba[],
    tokens: Record<TokenName, TimelineInk>
): { fill: Rgba; kept: number } {
    if (nameReads(grounds, shown, tokens)) {
        return { fill: shown, kept: 1 };
    }
    const moved = fillMover(shown, tokens);
    const kept = largestThatHolds((amount) => nameReads(grounds, moved(amount), tokens));
    return { fill: moved(kept), kept };
}

/** The closest fill to the shown colour that accepts its outlines, beyond the move its name needed. */
function outlineFill(
    shown: Rgba,
    fromKept: number,
    tokens: Record<TokenName, TimelineInk>,
    accepts: (fill: Rgba) => boolean
): Rgba {
    const moved = fillMover(shown, tokens);
    const kept = largestThatHolds((amount) => accepts(moved(amount * fromKept)));
    return moved(kept * fromKept);
}

/** Whether a line reads on every ground, plain and under a comp region. */
function lineReads(grounds: readonly Rgba[], tokens: Record<TokenName, TimelineInk>): (line: Rgba) => boolean {
    const comp = (color: Rgba): Rgba => over(tokens.comp.rgba, COMP_REGION_ALPHA, color);
    return (line) =>
        grounds.every(
            (ground) => contrast(line, ground) >= MARK_CONTRAST && contrast(comp(line), comp(ground)) >= MARK_CONTRAST
        );
}

/** The nearest reading line to `preferred`, moved from the theme's text ink, white or black. */
function fallbackTakeLine(
    reads: (line: Rgba) => boolean,
    preferred: Rgba,
    tokens: Record<TokenName, TimelineInk>
): Rgba | null {
    for (const base of [tokens.textPrimary.rgba, WHITE, BLACK]) {
        if (reads(base)) {
            return fadedTo(base, preferred, reads);
        }
    }
    return null;
}

/** The chosen take's line: its shown colour where it reads, else the nearest reading fallback. */
function chosenTakeLine(
    grounds: readonly Rgba[],
    preferred: Rgba,
    tokens: Record<TokenName, TimelineInk>
): Rgba | null {
    const reads = lineReads(grounds, tokens);
    return reads(preferred) ? preferred : fallbackTakeLine(reads, preferred, tokens);
}

/** Another take's line: a grey where it reads, else the nearest reading fallback. */
function otherTakeLine(grounds: readonly Rgba[], tokens: Record<TokenName, TimelineInk>): Rgba | null {
    const reads = lineReads(grounds, tokens);
    const grey = tokens.textSecondary.rgba;
    if (reads(grey)) {
        return fadedTo(grey, tokens.lane.rgba, reads);
    }
    return fallbackTakeLine(reads, grey, tokens);
}

/** Every ground a chosen take's outline is read on, with its fill over each. */
function chosenOutlineGrounds(own: TakeGrounds, fill: Rgba, lanes: readonly Rgba[]): Rgba[] {
    const filled = own.all.map((ground) => over(fill, CHOSEN_TAKE_TINT_ALPHA, ground));
    const laneFilled = lanes.map((lane) => over(fill, CHOSEN_TAKE_TINT_ALPHA, lane));
    return [...own.bodies, ...filled, ...lanes, ...laneFilled];
}

/**
 * Whether an offered track or clip colour is itself behind a fill that has to move. A clip under a
 * take beside an arbitrary clip is not the cause when the stack of offered clips alone reads.
 */
function offeredColoursCause(
    trackColor: string,
    stacks: readonly (readonly string[])[],
    fill: Rgba,
    sources: TakeSources
): boolean {
    if (STOCK_COLOURS.includes(trackColor)) {
        return true;
    }
    const offered = stacks
        .map((stack) => stack.filter((color) => STOCK_COLOURS.includes(color)))
        .filter((stack) => stack.length > 0);
    if (offered.length === 0) {
        return false;
    }
    const { tokens } = sources;
    const lanes = [tokens.lane.rgba, tokens.folderRow.rgba, tokens.folderLane.rgba];
    const grounds = chosenOutlineGrounds(takeGrounds(offered, sources), fill, lanes);
    return chosenTakeLine(grounds, sources.shownColour(trackColor), tokens) === null;
}

/**
 * A take's fill stays its shown track colour while its name reads and a line reads on every ground,
 * plain and comp-tinted. An arbitrary clip's content may make that impossible; the fill then moves
 * along the name's direction only as far as a reading line needs. An offered track or clip colour
 * that causes the failure leaves the fill where the name put it. Another take is veiled in the lane's
 * colour and lined in a grey; both outlines prefer their existing look.
 */
function createTakeInk(sources: TakeSources): TimelinePalette['takeInk'] {
    const { tokens } = sources;
    const lanes = [tokens.lane.rgba, tokens.folderRow.rgba, tokens.folderLane.rgba];
    return (trackColor, clipStacks, chosen) => {
        const shown = sources.shownColour(trackColor);
        const own = takeGrounds(clipStacks, sources);
        if (!chosen) {
            const veiled = own.all.map((ground) => over(tokens.lane.rgba, OTHER_TAKE_VEIL_ALPHA, ground));
            const line = otherTakeLine([tokens.lane.rgba, ...veiled], tokens) ?? tokens.textPrimary.rgba;
            return { fill: tokens.lane, fillAlpha: OTHER_TAKE_VEIL_ALPHA, line: inkOf(line) };
        }
        const nameGrounds = [...own.underName, ...lanes];
        const accepts = (fill: Rgba): boolean =>
            nameReads(nameGrounds, fill, tokens) &&
            chosenTakeLine(chosenOutlineGrounds(own, fill, lanes), shown, tokens) !== null;
        const nameMove = nameFill(shown, nameGrounds, tokens);
        let fill = nameMove.fill;
        if (!accepts(fill) && !offeredColoursCause(trackColor, clipStacks, fill, sources)) {
            fill = outlineFill(shown, nameMove.kept, tokens, accepts);
        }
        const line = chosenTakeLine(chosenOutlineGrounds(own, fill, lanes), shown, tokens) ?? shown;
        return { fill: inkOf(fill), fillAlpha: CHOSEN_TAKE_TINT_ALPHA, line: inkOf(line) };
    };
}

function createTakeInkCache(sources: TakeSources): TimelinePalette['takeInk'] {
    const takeInk = createTakeInk(sources);
    const chosenCache = new Map<string, TakeInk>();
    const otherCache = new Map<string, TakeInk>();
    return (trackColor, clipStacks, chosen) => {
        const track = trackColor || TRACK_COLOR_PALETTE[0];
        const stacks = clipStacks
            .filter((stack) => stack.length > 0)
            .map((stack) => stack.map((color) => color || track));
        const key = `${track}\u0000${stacks.map((stack) => stack.join('\u0001')).join('\u0002')}`;
        const cache = chosen ? chosenCache : otherCache;
        const cached = cache.get(key);
        if (cached) {
            return cached;
        }
        const ink = takeInk(track, stacks, chosen);
        if (cache.size >= MAX_CACHED_CLIP_COLOURS) {
            cache.clear();
        }
        cache.set(key, ink);
        return ink;
    };
}

type TokenValue = { name: TokenName; value: string };

type SettingValue = { name: SettingName; value: string };

function themeSettings(values: readonly SettingValue[]): ThemeSettings {
    const setting = (name: SettingName): string => values.find((entry) => entry.name === name)?.value ?? '';
    // Without a stylesheet the body and edge are the clip's colour itself and the handles are opaque.
    const share = (name: SettingName): number => {
        const value = Number.parseFloat(setting(name)) / 100;
        return Number.isFinite(value) ? value : 1;
    };
    const maxChroma = Number.parseFloat(setting('maxChroma'));
    return {
        liftsColour: setting('clipSource') === 'lifted',
        maxChroma: Number.isFinite(maxChroma) ? maxChroma : Number.POSITIVE_INFINITY,
        edgeWeight: share('edgeWeight'),
        bodyShares: { top: share('bodyTopWeight'), bottom: share('bodyBottomWeight') },
        handleAlpha: share('handleAlpha'),
    };
}

function createPalette(values: readonly TokenValue[], settings: ThemeSettings): TimelinePalette {
    const tokens = Object.fromEntries(values.map(({ name, value }) => [name, tokenInk(value)])) as Record<
        TokenName,
        TimelineInk
    >;
    const mixClipInk = createClipInkMixer(tokens, settings);
    const clipInk = createClipInkCache(mixClipInk);
    let mutedName: TimelineInk | null = null;
    return {
        ...tokens,
        handleAlpha: settings.handleAlpha,
        clipInk,
        takeInk: createTakeInkCache({
            tokens,
            clipInk,
            shownColour: (color) => clampRgba(mixedColour(color, settings)),
        }),
        clipNameInk(muted) {
            if (!muted) {
                return tokens.clipName;
            }
            mutedName ??= mutedNameInk(tokens, mixClipInk);
            return mutedName;
        },
    };
}

let lastValues: readonly TokenValue[] = [];
let lastSettings: readonly SettingValue[] = [];
let lastPalette: TimelinePalette | null = null;

function readToken(name: TokenName): string {
    return resolveToken(TOKEN_PROPERTIES[name], UNSTYLED_TOKEN_COLOR);
}

function readSetting(name: SettingName): string {
    return resolveToken(SETTING_PROPERTIES[name], '');
}

/** Whether a token has another value than when the last palette was made. */
function tokensChanged(): boolean {
    for (const { name, value } of lastValues) {
        if (readToken(name) !== value) {
            return true;
        }
    }
    for (const { name, value } of lastSettings) {
        if (readSetting(name) !== value) {
            return true;
        }
    }
    return false;
}

/** The current palette. The same object comes back until a token changes, so a steady frame allocates nothing. */
export function readTimelinePalette(): TimelinePalette {
    const changed = lastPalette === null || tokensChanged();
    if (changed || !lastPalette) {
        lastValues = TOKEN_NAMES.map((name) => ({ name, value: readToken(name) }));
        lastSettings = SETTING_NAMES.map((name) => ({ name, value: readSetting(name) }));
        lastPalette = createPalette(lastValues, themeSettings(lastSettings));
    }
    return lastPalette;
}
