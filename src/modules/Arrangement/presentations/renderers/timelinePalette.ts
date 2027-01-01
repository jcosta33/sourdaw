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

type ClipBodies = Pick<ClipInk, 'bodyTop' | 'bodyBottom'>;
type ClipEdges = Pick<ClipInk, 'bodyTop' | 'bodyBottom' | 'edge'>;

/** A take's box: the fill, see-through, and the outline round it. */
export type TakeInk = { fill: TimelineInk; fillAlpha: number; line: TimelineInk };

/** A channel-wise box covering a set of grounds. */
type GroundBox = { lo: Rgba; hi: Rgba };
/** Exact grounds, or a box covering every one when there are too many to enumerate. */
type Grounds = readonly Rgba[] | GroundBox;
type GroundBoxCategories = { boxes: readonly GroundBox[] };
type LineGrounds = Grounds | GroundBoxCategories;

const TOKEN_PROPERTIES = {
    lane: '--color-timeline-lane',
    folderRow: '--color-timeline-folder-row',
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
    comp: '--color-timeline-comp',
} as const;

type TokenName = keyof typeof TOKEN_PROPERTIES;

type Tokens = Record<TokenName, TimelineInk>;

type ClipStacks = readonly (readonly string[])[];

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

export type TimelinePalette = Tokens & {
    /** How strong the handles of a selected clip are. */
    handleAlpha: number;
    clipInk: (color: string, variant: ClipInkVariant) => ClipInk;
    /** Clip name ink; muting a clip or its track fades the name. */
    clipNameInk: (muted: boolean) => TimelineInk;
    /** A take of a track of `trackColor` lying on each ordered stack of `clipStacks`, chosen or not. */
    takeInk: (trackColor: string, clipStacks: ClipStacks, chosen: boolean) => TakeInk;
};

/** How much of its colour a clip body keeps at its top and bottom. */
type BodyShares = { top: number; bottom: number };
const CLIP_VARIANTS: readonly ClipInkVariant[] = ['rest', 'selected', 'muted', 'mutedSelected'];
/** The fades a clip of each variant is drawn at: playing or ghost, or muted. */
const VARIANT_FADES: Record<ClipInkVariant, readonly ClipFade[]> = {
    rest: [clipFade({ muted: false, ghost: false }), clipFade({ muted: false, ghost: true })],
    selected: [clipFade({ muted: false, ghost: false }), clipFade({ muted: false, ghost: true })],
    muted: [clipFade({ muted: true, ghost: false })],
    mutedSelected: [clipFade({ muted: true, ghost: false })],
};
/** How much of the track colour fills a chosen take, and how much of the lane veils another. */
const CHOSEN_TAKE_TINT_ALPHA = 0.65;
const OTHER_TAKE_VEIL_ALPHA = 0.6;
/**
 * A take outline and a muted clip's content are faded to this, and a ring holds it: just over the
 * 3:1 they must keep.
 */
const MARK_CONTRAST = 3.05;
const STOCK_COLOURS = [...TRACK_COLOR_PALETTE, ...SECTION_COLORS, ...TRACK_COLOR_PRESETS, ...CLIP_COLOR_PRESETS];
const MAX_CACHED_CLIP_COLOURS = 256;
const UNPARSABLE_CLIP_COLOUR: Rgba = [0.4, 0.4, 0.4, 1];
const WHITE: Rgba = [1, 1, 1, 1];
const NAME_CONTRAST = 4.5;
/** Stacks up to this depth enumerate their grounds; deeper ones keep a box that covers them. */
const EXACT_STACK_DEPTH = 3;
/** Exact name grounds prune to this many Pareto hardests before a covering box takes over. */
const MAX_NAME_GROUNDS = 1024;

function inkOf(rgba: Rgba): TimelineInk {
    const drawn = clampRgba(rgba);
    const [red, green, blue, alpha] = drawn;
    const channels = `${Math.round(red * 255)}, ${Math.round(green * 255)}, ${Math.round(blue * 255)}`;
    return { css: alpha < 1 ? `rgba(${channels}, ${alpha})` : `rgb(${channels})`, rgba: drawn };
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
    for (let step = 0; step < 16; step++) {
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
function bodySource(color: Rgba, weights: BodyShares, tokens: Tokens): Rgba {
    const bodies = (source: Rgba): [Rgba, Rgba] => [
        clampRgba(mixOklab(source, weights.top, tokens.bodyTopGround.rgba)),
        clampRgba(mixOklab(source, weights.bottom, tokens.bodyBottomGround.rgba)),
    ];
    const reads = (source: Rgba): boolean =>
        bodies(source).every((body) => contrast(tokens.clipName.rgba, body) >= NAME_CONTRAST);
    const stands = (source: Rgba): boolean =>
        bodies(source).every((body) => separationOklab(body, tokens.lane.rgba) >= 5);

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
 * The ring of a selected clip: the ring token where it reads on every body the clip can be shown
 * with, else brought towards the lit light only as far as that takes. A top line it parts from, it
 * goes on parting from.
 */
function ringInk({ bodyTop, bodyBottom, edge }: ClipEdges, fades: readonly ClipFade[], tokens: Tokens): TimelineInk {
    const lane = tokens.lane.rgba;
    const bodies = fades.flatMap((fade) => [bodyTop, bodyBottom].map((paint) => over(paint.rgba, fade.body, lane)));
    const parted = fades
        .map((fade) => over(edge.rgba, fade.body, lane))
        .filter((line) => contrast(tokens.lit.rgba, line) >= 3);
    const reads = (ring: Rgba): boolean =>
        bodies.every((body) => contrast(ring, body) >= MARK_CONTRAST) &&
        parted.every((line) => contrast(ring, line) >= 3);
    return reads(tokens.lit.rgba) ? tokens.lit : inkOf(fadedTo(tokens.brightLit.rgba, tokens.lit.rgba, reads));
}

/** Both ends of a muted clip's body as drawn, over every ground a clip row is filled with. */
function mutedBodies({ bodyTop, bodyBottom }: ClipBodies, { lane, folderRow, folderLane }: Tokens): Rgba[] {
    const { body } = clipFade({ muted: true, ghost: false });
    return [lane, folderRow, folderLane].flatMap((ground) =>
        [bodyTop, bodyBottom].map((paint) => over(paint.rgba, body, ground.rgba))
    );
}

/**
 * The name of a muted clip: the name ink as see-through as it can be and still read well on every
 * stock colour's muted body, and at 4.5:1 on the lightest any colour can give. One ink for all
 * colours, as the label pictures are kept by it. It mixes rather than looks up those colours' inks,
 * so that none it needs only here can push the ink of a drawn clip out of the cache.
 */
function mutedNameInk(tokens: Tokens, mixClipInk: TimelinePalette['clipInk']): TimelineInk {
    const bodiesOf = (colors: readonly string[]): Rgba[] =>
        colors.flatMap((color) =>
            (['muted', 'mutedSelected'] as const).flatMap((variant) => mutedBodies(mixClipInk(color, variant), tokens))
        );
    const stock = bodiesOf(STOCK_COLOURS);
    const lightest = bodiesOf(['#ffffff', '#ffff00', '#00ff00']);
    const [red, green, blue] = tokens.clipName.rgba;
    const reads = (alpha: number): boolean => {
        const readsAt = (least: number) => (body: Rgba) =>
            contrast(over(tokens.clipName.rgba, alpha, body), body) >= least;
        return stock.every(readsAt(4.85)) && lightest.every(readsAt(NAME_CONTRAST));
    };
    const thinned = largestThatHolds((amount) => reads(1 - amount));
    return inkOf([red, green, blue, 1 - thinned]);
}

type Theme = { liftsColour: boolean; maxChroma: number; edgeWeight: number; shares: BodyShares; handleAlpha: number };

/**
 * The colour a clip's and a take's inks are mixed from, at the theme's chroma at most. A lifted one
 * is clamped before it is mixed; a stored one is mixed whole, as color-mix does.
 */
function mixedColour(color: string, { liftsColour, maxChroma }: Theme): Rgba {
    if (liftsColour) {
        const lifted = parseCssColor(liftSignalColor(color)) ?? UNPARSABLE_CLIP_COLOUR;
        return clampRgba(limitChroma(lifted, maxChroma));
    }
    return limitChroma(parseCssColor(color) ?? UNPARSABLE_CLIP_COLOUR, maxChroma);
}

/** Mixes a clip's inks. Every call mixes anew; `createClipInkCache` keeps what the timeline draws. */
function createClipInkMixer(tokens: Tokens, settings: Theme): TimelinePalette['clipInk'] {
    const { liftsColour, edgeWeight, shares } = settings;
    const selectedShares: BodyShares = {
        top: Math.min(1, shares.top + 0.12),
        bottom: Math.min(1, shares.bottom + 0.11),
    };
    const bodyWeights: Record<ClipInkVariant, BodyShares & { chroma: number }> = {
        rest: { ...shares, chroma: 1 },
        selected: { ...selectedShares, chroma: 1 },
        muted: { ...shares, chroma: 0.4 },
        mutedSelected: { ...selectedShares, chroma: 0.4 },
    };
    return (color, variant) => {
        const weights = bodyWeights[variant];
        const source = scaleChroma(mixedColour(color, settings), weights.chroma);
        const body = bodySource(source, weights, tokens);
        const bodyTop = inkOf(mixOklab(body, weights.top, tokens.bodyTopGround.rgba));
        const bodyBottom = inkOf(mixOklab(body, weights.bottom, tokens.bodyBottomGround.rgba));
        // A lifted colour's notes read as mixed; a stored one's may have to be moved.
        let content = mixOklab(source, 0.52, tokens.noteGround.rgba);
        if (!liftsColour) {
            const bodies = [bodyTop.rgba, bodyBottom.rgba];
            const reads = (ink: Rgba): boolean => bodies.every((body) => contrast(ink, body) >= 3);
            if (!reads(content)) {
                const towardsGround = (share: number): Rgba => mixOklab(content, share, tokens.noteGround.rgba);
                content = towardsGround(largestThatHolds((share) => reads(towardsGround(share))));
            }
        }
        if (variant === 'muted' || variant === 'mutedSelected') {
            const towards = over(bodyTop.rgba, clipFade({ muted: true, ghost: false }).body, tokens.lane.rgba);
            const bodies = mutedBodies({ bodyTop, bodyBottom }, tokens);
            content = fadedTo(content, towards, (ink) => bodies.every((body) => contrast(ink, body) >= MARK_CONTRAST));
        }
        const edge = inkOf(mixOklab(source, edgeWeight, tokens.clipEdge.rgba));
        return {
            bodyTop,
            bodyBottom,
            edge,
            mark: inkOf(mixOklab(source, 0.7, tokens.clipMark.rgba)),
            content: inkOf(content),
            ring: ringInk({ bodyTop, bodyBottom, edge }, VARIANT_FADES[variant], tokens),
        };
    };
}

/** The cached value for `key`, made and kept when it is not there yet. */
function cacheValue<Value>(cache: Map<string, Value>, key: string, make: () => Value): Value {
    let value = cache.get(key);
    if (value === undefined) {
        value = make();
        if (cache.size >= MAX_CACHED_CLIP_COLOURS) {
            cache.clear();
        }
        cache.set(key, value);
    }
    return value;
}

function createClipInkCache(mixClipInk: TimelinePalette['clipInk']): TimelinePalette['clipInk'] {
    const caches: Record<ClipInkVariant, Map<string, ClipInk>> = {
        rest: new Map(),
        selected: new Map(),
        muted: new Map(),
        mutedSelected: new Map(),
    };
    return (color, variant) => cacheValue(caches[variant], color, () => mixClipInk(color, variant));
}

/** `ink` at `alpha` over `ground`, as a see-through quad is composited. */
function over(ink: Rgba, alpha: number, ground: Rgba): Rgba {
    const mix = (channel: 0 | 1 | 2): number => ink[channel] * alpha + ground[channel] * (1 - alpha);
    return [mix(0), mix(1), mix(2), 1];
}

/** `ink` if every ground lets it read, faded as far towards `fade` as that allows. */
function fadedTo(ink: Rgba, fade: Rgba, reads: (candidate: Rgba) => boolean): Rgba {
    const towards = (share: number): Rgba => (share === 0 ? clampRgba(ink) : clampRgba(mixOklab(fade, share, ink)));
    return towards(largestThatHolds((share) => reads(towards(share))));
}

/** Where a take's inks come from: the theme's tokens and clip inks, and a colour as it is shown. */
type TakeSources = { tokens: Tokens; clipInk: TimelinePalette['clipInk']; shownColour: (color: string) => Rgba };

/** One clip's body and the content that may lie on it, at the alphas they are drawn. */
type ClipPaint = { body: Rgba; bodyAlpha: number; content: Rgba; contentAlphas: readonly number[] };

/** A clip colour's paints over one ground: its body alone, and each look with its content. */
function clipPaints(color: string, level: number, thinned: boolean, sources: TakeSources): ClipPaint[] {
    return CLIP_VARIANTS.flatMap((variant) => {
        const ink = sources.clipInk(color, variant);
        return VARIANT_FADES[variant].flatMap((fade) => {
            const bodyAlpha = fade.body * (level > 0 ? OVERLAP_BODY_ALPHA : 1);
            const alphas = fade.content === 1 ? [1] : [fade.content, 1];
            return [ink.bodyTop, ink.bodyBottom].map((paint) => ({
                body: paint.rgba,
                bodyAlpha,
                content: ink.content.rgba,
                contentAlphas: alphas.map((alpha) => alpha * (thinned ? CONTENT_SHARE_BEHIND_TAKE_NAME : 1)),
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
            return [body].concat(paint.contentAlphas.map((alpha) => over(paint.content, alpha, body)));
        })
    );
}

/** The box covering `points`; an empty list is the empty box, which merges away. */
function boundsOfPoints(points: readonly Rgba[]): GroundBox {
    let lo: Rgba = [Infinity, Infinity, Infinity, 1];
    let hi: Rgba = [-Infinity, -Infinity, -Infinity, 1];
    for (const [red, green, blue] of points) {
        lo = [Math.min(lo[0], red), Math.min(lo[1], green), Math.min(lo[2], blue), 1];
        hi = [Math.max(hi[0], red), Math.max(hi[1], green), Math.max(hi[2], blue), 1];
    }
    return { lo, hi };
}

/** The box covering both boxes. */
function mergeBoxes(one: GroundBox, other: GroundBox): GroundBox {
    return {
        lo: [Math.min(one.lo[0], other.lo[0]), Math.min(one.lo[1], other.lo[1]), Math.min(one.lo[2], other.lo[2]), 1],
        hi: [Math.max(one.hi[0], other.hi[0]), Math.max(one.hi[1], other.hi[1]), Math.max(one.hi[2], other.hi[2]), 1],
    };
}

/** `ink` at `alpha` over every ground in `box`, as a box covering the results. */
function overBox(ink: Rgba, alpha: number, box: GroundBox): GroundBox {
    return { lo: over(ink, alpha, box.lo), hi: over(ink, alpha, box.hi) };
}

/** The eight corners of `box`, where its channel-wise extremes meet. */
function corners({ lo, hi }: GroundBox): Rgba[] {
    return [lo[0], hi[0]].flatMap((red) =>
        [lo[1], hi[1]].flatMap((green) => [lo[2], hi[2]].map((blue): Rgba => [red, green, blue, 1]))
    );
}

/** Whether the name ink is lighter than the lane, as in a dark theme. */
function hasLightName(tokens: Tokens): boolean {
    return luminance(tokens[TAKE_NAME_INK].rgba) > luminance(tokens.lane.rgba);
}

/**
 * Only these of `grounds` can be the hardest to read a name on behind a fill. One that is in no
 * channel nearer the name ink than another stays no nearer under a fill and a tint, so it is left
 * out. Which of the rest is worst depends on the fill.
 */
function hardestGrounds(grounds: readonly Rgba[], lightName: boolean): Rgba[] {
    const towards = lightName ? 1 : -1;
    const covers = (a: Rgba, b: Rgba): boolean =>
        towards * (a[0] - b[0]) >= 0 && towards * (a[1] - b[1]) >= 0 && towards * (a[2] - b[2]) >= 0;

    let hardest: Rgba[] = [];
    for (const ground of grounds) {
        if (!hardest.some((kept) => covers(kept, ground))) {
            hardest = hardest.filter((kept) => !covers(ground, kept));
            hardest.push(ground);
        }
    }
    return hardest;
}

/** Every ground a take can lie on over its clip stacks, and the grounds its name reads worst on. */
type TakeGrounds =
    | { boxed: false; bodies: Rgba[]; all: Rgba[]; underName: Grounds }
    | { boxed: true; bodies: GroundBox; all: GroundBox; underName: Grounds };

/**
 * Every ground the names of the stacks read over. Exact per-stack frontiers are kept while their
 * accumulated length is within the cap; past it, completed stacks keep their boxes and the current
 * stack's box continues through its remaining clips. The name-only fill is approximated
 * conservatively above the cap; the outline and comp-tint guarantees still hold, and the cap adds
 * no other fill movement.
 */
function takeNameGrounds(stacks: ClipStacks, sources: TakeSources): Grounds {
    const lightName = hasLightName(sources.tokens);
    let names: Rgba[] = [];
    const boxes: GroundBox[] = [];
    for (const stack of stacks) {
        let all: Rgba[] = [sources.tokens.lane.rgba];
        for (const [index, color] of stack.entries()) {
            all = hardestGrounds(composePaints(all, clipPaints(color, index, true, sources), false), lightName);
            if (all.length + names.length > MAX_NAME_GROUNDS) {
                let box = boundsOfPoints(all);
                for (const [offset, rest] of stack.slice(index + 1).entries()) {
                    const paints = clipPaints(rest, index + 1 + offset, true, sources);
                    box = boundsOfPoints(composePaints(corners(box), paints, false));
                }
                // Completed stacks keep their own box; the current stack's later clips apply only to its box.
                boxes.push(box, boundsOfPoints(names));
                all = names = [];
                break;
            }
        }
        names = names.concat(all);
    }
    if (boxes.length > 0) {
        boxes.push(boundsOfPoints(names));
        return boxes.reduce(mergeBoxes);
    }
    return hardestGrounds(names, lightName);
}

function takeGrounds(stacks: ClipStacks, sources: TakeSources): TakeGrounds {
    const underName = takeNameGrounds(stacks, sources);
    if (stacks.some((stack) => stack.length > EXACT_STACK_DEPTH)) {
        const present = stacks.filter((stack) => stack.length > 0);
        const parts = present.map((stack) => {
            let bodies = boundsOfPoints([sources.tokens.lane.rgba]);
            let all = boundsOfPoints([sources.tokens.lane.rgba]);
            for (const [index, color] of stack.entries()) {
                const paints = clipPaints(color, index, false, sources);
                bodies = boundsOfPoints(composePaints(corners(bodies), paints, true));
                all = boundsOfPoints(composePaints(corners(all), paints, false));
            }
            return { bodies, all };
        });
        return {
            boxed: true,
            bodies: parts.map((part) => part.bodies).reduce(mergeBoxes),
            all: parts.map((part) => part.all).reduce(mergeBoxes),
            underName,
        };
    }
    let bodies: Rgba[] = [];
    let all: Rgba[] = [];
    for (const stack of stacks) {
        let stackBodies = [sources.tokens.lane.rgba];
        let stackAll = [sources.tokens.lane.rgba];
        for (const [index, color] of stack.entries()) {
            const paints = clipPaints(color, index, false, sources);
            stackBodies = composePaints(stackBodies, paints, true);
            stackAll = composePaints(stackAll, paints, false);
        }
        bodies = bodies.concat(stackBodies);
        all = all.concat(stackAll);
    }
    return { boxed: false, bodies, all, underName };
}

/** Whether the name ink reads on a chosen fill over every ground. */
function nameReads(grounds: Grounds, fill: Rgba, tokens: Tokens): boolean {
    const name = tokens[TAKE_NAME_INK].rgba;
    const readFill = parseCssColor(inkOf(fill).css) ?? fill;
    const listed = 'hi' in grounds ? [hasLightName(tokens) ? grounds.hi : grounds.lo] : grounds;
    return listed.every((ground) => {
        const behind = over(readFill, CHOSEN_TAKE_TINT_ALPHA, ground);
        const tinted = over(tokens.comp.rgba, COMP_REGION_ALPHA, behind);
        return contrast(name, behind) >= NAME_CONTRAST && contrast(name, tinted) >= NAME_CONTRAST;
    });
}

/** Whether `line` is lighter than every ground in `box` or darker than every one, and reads at that end. */
function readsBox(box: GroundBox, line: Rgba): boolean {
    const value = luminance(line);
    if (value > luminance(box.hi)) {
        return contrast(line, box.hi) >= MARK_CONTRAST;
    }
    if (value < luminance(box.lo)) {
        return contrast(line, box.lo) >= MARK_CONTRAST;
    }
    return false;
}

/** Whether a line reads on every ground, plain and under a comp region. */
function lineReads(grounds: LineGrounds, tokens: Tokens): (line: Rgba) => boolean {
    const comp = (color: Rgba): Rgba => over(tokens.comp.rgba, COMP_REGION_ALPHA, color);
    const readsPair = (one: Rgba, two: Rgba): boolean => contrast(one, two) >= MARK_CONTRAST;
    if (!('hi' in grounds) && !('boxes' in grounds)) {
        return (line) => grounds.every((ground) => readsPair(line, ground) && readsPair(comp(line), comp(ground)));
    }
    const boxes = 'boxes' in grounds ? grounds.boxes : [grounds];
    const read = boxes.map((box) => ({ box, tinted: overBox(tokens.comp.rgba, COMP_REGION_ALPHA, box) }));
    return (line) => read.every(({ box, tinted }) => readsBox(box, line) && readsBox(tinted, comp(line)));
}

/** The nearest reading line to `preferred`, moved from the theme's text ink, white or black. */
function fallbackTakeLine(reads: (line: Rgba) => boolean, preferred: Rgba, tokens: Tokens): Rgba | null {
    for (const base of [tokens.textPrimary.rgba, WHITE, [0, 0, 0, 1] satisfies Rgba]) {
        if (reads(base)) {
            return fadedTo(base, preferred, reads);
        }
    }
    return null;
}

/** The chosen take's line: its shown colour where it reads, else the nearest reading fallback. */
function chosenTakeLine(grounds: LineGrounds, preferred: Rgba, tokens: Tokens): Rgba | null {
    const reads = lineReads(grounds, tokens);
    return reads(preferred) ? preferred : fallbackTakeLine(reads, preferred, tokens);
}

/** Every ground a chosen take's outline is read on, with its fill over each. */
function chosenOutlineGrounds(own: TakeGrounds, fill: Rgba, lanes: readonly Rgba[]): LineGrounds {
    const laneFilled = lanes.map((lane) => over(fill, CHOSEN_TAKE_TINT_ALPHA, lane));
    if (!own.boxed) {
        const filled = own.all.map((ground) => over(fill, CHOSEN_TAKE_TINT_ALPHA, ground));
        return own.bodies.concat(filled, lanes, laneFilled);
    }
    const boxes = [
        own.bodies,
        overBox(fill, CHOSEN_TAKE_TINT_ALPHA, own.all),
        boundsOfPoints(lanes),
        boundsOfPoints(laneFilled),
    ];
    return { boxes };
}

/**
 * Whether an offered track or clip colour is itself behind a fill that has to move. A clip under a
 * take beside an arbitrary clip is not the cause when the stack of offered clips alone reads.
 */
function offeredColoursCause(trackColor: string, stacks: ClipStacks, fill: Rgba, sources: TakeSources): boolean {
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
            const lane = tokens.lane.rgba;
            let grounds: Grounds;
            if (own.boxed) {
                grounds = mergeBoxes(boundsOfPoints([lane]), overBox(lane, OTHER_TAKE_VEIL_ALPHA, own.all));
            } else {
                grounds = [lane].concat(own.all.map((ground) => over(lane, OTHER_TAKE_VEIL_ALPHA, ground)));
            }
            const reads = lineReads(grounds, tokens);
            const grey = tokens.textSecondary.rgba;
            const ink = reads(grey) ? fadedTo(grey, lane, reads) : fallbackTakeLine(reads, grey, tokens);
            return { fill: tokens.lane, fillAlpha: OTHER_TAKE_VEIL_ALPHA, line: inkOf(ink ?? tokens.textPrimary.rgba) };
        }
        const below = own.underName;
        const nameGrounds = 'hi' in below ? mergeBoxes(below, boundsOfPoints(lanes)) : below.concat(lanes);
        const accepts = (fill: Rgba): boolean =>
            nameReads(nameGrounds, fill, tokens) &&
            chosenTakeLine(chosenOutlineGrounds(own, fill, lanes), shown, tokens) !== null;
        const lightName = hasLightName(tokens);
        const moved = (kept: number): Rgba => {
            if (lightName) {
                return clampRgba(scaleLightness(shown, kept));
            }
            return clampRgba(mixOklab(shown, kept, WHITE));
        };
        let kept = 1;
        let fill = shown;
        if (!nameReads(nameGrounds, fill, tokens)) {
            kept = largestThatHolds((amount) => nameReads(nameGrounds, moved(amount), tokens));
            fill = moved(kept);
        }
        if (!accepts(fill) && !offeredColoursCause(trackColor, clipStacks, fill, sources)) {
            const outlineKept = largestThatHolds((amount) => accepts(moved(amount * kept)));
            fill = moved(outlineKept * kept);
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
        return cacheValue(cache, key, () => takeInk(track, stacks, chosen));
    };
}

type TokenValue = { name: TokenName; value: string };

type SettingValue = { name: SettingName; value: string };

function themeSettings(values: readonly SettingValue[]): Theme {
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
        shares: { top: share('bodyTopWeight'), bottom: share('bodyBottomWeight') },
        handleAlpha: share('handleAlpha'),
    };
}

function createPalette(values: readonly TokenValue[], settings: Theme): TimelinePalette {
    const tokens = Object.fromEntries(values.map(({ name, value }) => [name, tokenInk(value)])) as Tokens;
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
