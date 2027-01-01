/** What a clip looks like, decided once for both timeline renderers. Sizes are CSS px. */

import { LOOP_MODULO_NOISE_TOLERANCE, resolveClipLoopPassGrid } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { TRACK_COLOR_PALETTE } from '../../models/ColorPalette';
import {
    clipBottomInsetCssPx,
    CLIP_TOP_INSET_CSS_PX,
    isNoteAreaAtLeast,
    resolveMidiClipFrame,
} from '../../models/InlineMidiGeometry';
import { type ClipRenderModel, type TimelineRenderModel } from '../../models/TimelineRenderModel';

/** How far waveforms and placeholder bars stay from the clip's sides. */
export const CLIP_CONTENT_SIDE_INSET_CSS_PX = 2;
export const CLIP_CORNER_RADIUS_CSS_PX = 2;
/** The space between a clip and a neighbour that starts where it ends. */
export const CLIP_GAP_CSS_PX = 1;
/** The share of its own alpha a body keeps where it covers an earlier clip. */
export const OVERLAP_BODY_ALPHA = 0.55;
export const SELECTION_RING_CSS_PX = 1.5;
export const HINT_BAR_ALPHA = 0.35;
export const FADE_WEDGE_ALPHA = 0.45;
export const INLINE_BACKDROP_ALPHA = 0.5;
/** A 1 CSS px line or bar in device px, never so thin that it falls between two pixel centres. */
export function thinMarkPixels(dpr: number): number {
    return Math.max(1, dpr);
}
/** The inline editor's pitch lines. */
export const PITCH_LINE_CSS_PX = 0.5;

/** The width of the edge down the left of an inline note, in device px. */
export function noteEdgePixels(dpr: number): number {
    return Math.max(1, dpr / 2);
}

/**
 * The ink of that edge. A muted clip's notes are dimmed too near its edge ink to part two that touch,
 * so there the lane's ink reads as a gap.
 */
export function noteEdgeInk<Ink>(muted: boolean, edge: Ink, lane: Ink): Ink {
    return muted ? lane : edge;
}

/** A looped clip's seams: `count` of them inside the clip, `step` beats apart from `firstBeat`. */
type ClipSeams = Readonly<{ firstBeat: number; step: number; count: number }>;

/** Seams stand where the passes of the loop open, which a loop anchor can set off the clip's start. */
export function resolveClipSeams(clip: ClipRenderModel): ClipSeams {
    const { loopLengthBeats: step, iterationCount } = projectClipLoopExpansion({
        clipDurationBeats: clip.endBeat - clip.startBeat,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: true,
    });
    const { firstPassStartBeat, passCount } = resolveClipLoopPassGrid({
        startBeat: clip.startBeat,
        endBeat: clip.endBeat,
        loopOriginBeat: clip.loopOriginBeat,
        loopEnabled: true,
        loopLengthBeats: step,
        iterationCount,
    });

    let first = 1;
    while (first < passCount && firstPassStartBeat + first * step <= clip.startBeat + LOOP_MODULO_NOISE_TOLERANCE) {
        first += 1;
    }
    let last = passCount - 1;
    while (last >= first && firstPassStartBeat + last * step >= clip.endBeat - LOOP_MODULO_NOISE_TOLERANCE) {
        last -= 1;
    }
    return { firstBeat: firstPassStartBeat + first * step, step, count: Math.max(0, last - first + 1) };
}

/** The inline editor's notes are what the musician works on, so no name is drawn over them. */
export function showsClipName(clip: ClipRenderModel): boolean {
    return !clip.isInlineEditing;
}
/** Loop seams closer than this would fill the clip solid. */
export const MIN_SEAM_SPACING_CSS_PX = 4;
export const SEAM_DASH_CSS_PX = 3;
const SOLID_SEAM_SPACING_CSS_PX = 16;

/**
 * How far a clip's body, and its waveform, bars, fades and loop marks, are faded over the lane.
 * Notes and outlines never are: a merged run of notes is already drawn see-through. A muted clip's
 * content is faded in its ink instead, notes included. `wedge` is how strong the veil over a fade
 * is, and `underName` what is left of the waveform or bars behind a name in a short row.
 */
export type ClipFade = { body: number; content: number; wedge: number; underName: number };

// A ghost's content cannot go under 0.75 and keep a waveform at 3:1 on the light theme. Each
// `underName` is the most that keeps the name at 4.5:1 on the stock colour it is hardest to read on.
const PLAYING_FADE: ClipFade = { body: 1, content: 1, wedge: 1, underName: 0.38 };
const MUTED_FADE: ClipFade = { body: 0.38, content: 1, wedge: 0.8, underName: 0.13 };
const GHOST_FADE: ClipFade = { body: 0.4, content: 0.8, wedge: 0.8, underName: 0.6 };

/**
 * What is left of a clip's content behind the name of a take lying on it, the same in both themes
 * and every look: the most that keeps the name at 4.5:1 on every offered colour in the light theme.
 */
export const CONTENT_SHARE_BEHIND_TAKE_NAME = 0.12;

/** Rows lower than this have their name over the waveform. */
export const NAME_VEIL_ROW_HEIGHT_CSS_PX = 30;
/** How far past each end of the name the waveform is thinned. */
export const NAME_VEIL_PAD_CSS_PX = 3;
/** The stretch at the right of that box over which the waveform returns. */
export const NAME_VEIL_FADE_CSS_PX = 6;

/** The share of the waveform or bars drawn at `x`, for a name's box ending at `boxRight`. */
export function shareUnderName(x: number, boxRight: number, fadeWidth: number, underName: number): number {
    const returned = Math.max(0, Math.min(1, (x - (boxRight - fadeWidth)) / fadeWidth));
    return underName + (1 - underName) * returned;
}
const MAX_HINT_BARS = 80;
/** The note area of the shortest track row; a shorter lane has none to speak of. */
const MIN_WAVEFORM_AREA_CSS_PX = 5;

/**
 * The clip's rounded corner: how far in from its side a clip starts, on a row whose middle lies
 * `distance` from its top or bottom edge. A clip no wider than two radii stays square. All three
 * lengths are in one unit.
 */
export function clipCornerInset(distance: number, radius: number, clipWidth: number): number {
    if (distance >= radius || clipWidth <= radius * 2) {
        return 0;
    }
    return radius - Math.sqrt(radius ** 2 - (radius - distance) ** 2);
}

/** A fade line, from the clip's edge to the fade's inner end. */
export type FadeLine = { fromX: number; fromY: number; toX: number; toY: number };

/** The height a fade line has at `x`, for cutting it at a clip's side. */
export function lineYAt(x: number, { fromX, fromY, toX, toY }: FadeLine): number {
    return toX === fromX ? toY : fromY + ((x - fromX) / (toX - fromX)) * (toY - fromY);
}

export function clipColor(clip: Pick<ClipRenderModel, 'color'>, trackColor: string): string {
    return clip.color || trackColor || TRACK_COLOR_PALETTE[0];
}

/**
 * What a clip's look depends on. `muted` covers the clip's own mute and its track's, which look the
 * same and do not add up. Each renderer keeps one and fills it per clip.
 */
export type ClipState = { muted: boolean; selected: boolean; ghost: boolean };

export function isClipSelected(
    clip: Pick<ClipRenderModel, 'id'>,
    model: Pick<TimelineRenderModel, 'selectedClipId' | 'selectedClipIds'>
): boolean {
    return clip.id === model.selectedClipId || model.selectedClipIds.includes(clip.id);
}

export type ClipInkVariant = 'rest' | 'selected' | 'muted' | 'mutedSelected';

export function clipInkVariant({ muted, selected }: Pick<ClipState, 'muted' | 'selected'>): ClipInkVariant {
    if (muted) {
        return selected ? 'mutedSelected' : 'muted';
    }
    return selected ? 'selected' : 'rest';
}

export function clipFade({ muted, ghost }: Pick<ClipState, 'muted' | 'ghost'>): ClipFade {
    if (muted) {
        return MUTED_FADE;
    }
    return ghost ? GHOST_FADE : PLAYING_FADE;
}

export function clipDisplayName(clip: ClipRenderModel): string {
    return clip.isLinkedInstance ? `⧉ ${clip.name}` : clip.name;
}

/**
 * A loop seam is dashed, dash and gap alike, unless seams stand close: then it is one solid mark,
 * which costs one quad however tall the row, at the share of the alpha that lays down the same ink.
 */
export function seamStroke(spacingCssPx: number): { solid: boolean; alphaShare: number } {
    const solid = spacingCssPx < SOLID_SEAM_SPACING_CSS_PX;
    return { solid, alphaShare: solid ? 0.5 : 1 };
}

/**
 * How far inside its edge a clip's dashed outline runs: clear of the selection ring if it has one.
 * Null when the clip is too small to hold an outline that far in, and then only the ring is drawn.
 */
export function outlineInset(selected: boolean, clipWidth: number, clipHeight: number): number | null {
    const inset = selected ? SELECTION_RING_CSS_PX : 0;
    return inset * 2 < Math.min(clipWidth, clipHeight) ? inset : null;
}

/** The dash, and the gap, of the outline that marches round a generating clip. */
export const GENERATING_DASH_CSS_PX = 4;
const GENERATING_DASH_CSS_PX_PER_SECOND = 20;

/** How far along the outline the generating dashes have marched, in CSS px, at `now` ms. */
export function generatingDashShift(now: number): number {
    return (now / 1000) * GENERATING_DASH_CSS_PX_PER_SECOND;
}

/** The "generating" pulse, from a monotonic clock in ms. */
export function generatingBodyAlpha(now: number): number {
    return (Math.sin(now / 150) + 1) * 0.15 + 0.1;
}

/** Where a fade line stands for a gain: full gain at the clip's top, silence at its foot. */
function fadeGainY(gain: number, top: number, height: number): number {
    return top + height * (1 - gain);
}

/** A fade-in that was not cut runs from silence to full gain. */
export function fadeInStartY(clip: ClipRenderModel, top: number, height: number): number {
    return fadeGainY(clip.fadeInStartGain ?? 0, top, height);
}

export function fadeInEndY(clip: ClipRenderModel, top: number, height: number): number {
    return fadeGainY(clip.fadeInEndGain ?? 1, top, height);
}

/** A fade-out that was not cut runs from full gain to silence. */
export function fadeOutStartY(clip: ClipRenderModel, top: number, height: number): number {
    return fadeGainY(clip.fadeOutStartGain ?? 1, top, height);
}

export function fadeOutEndY(clip: ClipRenderModel, top: number, height: number): number {
    return fadeGainY(clip.fadeOutEndGain ?? 0, top, height);
}

/** A clip body's top and height inside its track row, in the unit `pxScale` sizes one CSS px in. */
export function clipBodySpan(
    trackTop: number,
    trackHeight: number,
    pxScale: number,
    inline: boolean | undefined
): { top: number; height: number } {
    return {
        top: trackTop + CLIP_TOP_INSET_CSS_PX * pxScale,
        height: trackHeight - (CLIP_TOP_INSET_CSS_PX + clipBottomInsetCssPx(inline)) * pxScale,
    };
}

/**
 * A waveform's centre line and the reach of a full-scale peak either side of it: the note area under
 * the name, or the whole clip on a lane too short for one. The row is given in any unit; `pxScale`
 * is that unit's size of one CSS px.
 */
export function waveformGeometry(
    trackTop: number,
    trackHeight: number,
    pxScale: number
): { midY: number; amplitude: number } {
    let { contentTop, contentHeight } = resolveMidiClipFrame(false, 0, 0, trackTop, trackHeight, pxScale);
    if (!isNoteAreaAtLeast(contentHeight, MIN_WAVEFORM_AREA_CSS_PX, pxScale)) {
        ({ top: contentTop, height: contentHeight } = clipBodySpan(trackTop, trackHeight, pxScale, false));
    }
    return { midY: contentTop + contentHeight / 2, amplitude: contentHeight / 2 };
}

export type ClipContent = 'notes' | 'waveform' | 'bars' | 'none';

/** What a clip draws inside its body. A MIDI clip without notes is empty; inline editing draws its grid. */
export function clipContent(clip: ClipRenderModel, hasLoadedAudio: boolean): ClipContent {
    if (clip.type === 'midi') {
        return clip.midiNotes.length > 0 || clip.isInlineEditing === true ? 'notes' : 'none';
    }
    return hasLoadedAudio ? 'waveform' : 'bars';
}

/** Placeholder bars of an audio clip still loading. The count never grows with the clip's length. */
export function hintBarCount(clipWidth: number): number {
    return clipWidth > 20 ? Math.min(Math.floor(clipWidth / 2), MAX_HINT_BARS) : 0;
}

export function hintBarX(clipX: number, clipWidth: number, index: number, count: number): number {
    return clipX + CLIP_CONTENT_SIDE_INSET_CSS_PX + (index / count) * (clipWidth - CLIP_CONTENT_SIDE_INSET_CSS_PX * 2);
}

/** Seeded by how far into its clip a bar stands, so scrolling does not change it. */
export function hintBarHalfHeight(intoClip: number, clipHeight: number): number {
    return Math.abs(Math.sin(intoClip * 0.7) * Math.cos(intoClip * 0.3 + 1.5)) * clipHeight * 0.25;
}
