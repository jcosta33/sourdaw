import { type Clip } from '#/modules/Arrangement/stores';
import { stripPartialFadeEndpoints } from '#/utils/clipFadeEnvelope';
import { type AppAction } from '#/utils/handlerContract';
import { canvasFont } from '#/utils/UI/canvasFont';

import { type WaveformLayout } from '../renderers/waveform/waveformLayout';

import { type WaveformTimeline } from './waveformTimeline';

export type GripKind = 'start' | 'fadeIn' | 'fadeOut' | 'end';

/** Also the order the grips are tabbed through. */
export const GRIP_KINDS: readonly GripKind[] = ['start', 'fadeIn', 'fadeOut', 'end'];

export const GRIP_STEP_BEATS = 0.25;
const COARSE_STEP_BEATS = 1;
const MIN_CLIP_BEATS = 1;
const MAX_TRIM_BEATS = 256;
const FADE_GRIP_SIZE = 7;
const EDGE_GRIP_WIDTH = 4;
const EDGE_GRIP_HEIGHT = 22;
export const GRIP_REACH = 8;
/** How near, in pixels, a press lands on a warp marker. */
export const MARKER_REACH = 8;
const LABEL_GAP = 4;
const LABEL_PADDING = 2;

export type GripRange = { value: number; min: number; max: number };

type GripRect = { left: number; top: number; width: number; height: number };

export function isFadeGrip(kind: GripKind): boolean {
    return kind === 'fadeIn' || kind === 'fadeOut';
}

export function gripValue(kind: GripKind, clip: Clip): number {
    switch (kind) {
        case 'start':
            return clip.startBeat;
        case 'end':
            return clip.endBeat;
        case 'fadeIn':
            return clip.fadeInBeats;
        case 'fadeOut':
            return clip.fadeOutBeats;
    }
}

/** The song beat a grip stands on while it holds `value`. */
export function gripBeat(kind: GripKind, clip: Clip, value: number): number {
    if (kind === 'fadeIn') {
        return clip.startBeat + value;
    }
    if (kind === 'fadeOut') {
        return clip.endBeat - value;
    }
    return value;
}

/**
 * The values a grip may take. A clip already past a limit keeps its own value in range, so no step
 * moves it further than asked.
 */
export function gripRange(kind: GripKind, clip: Clip, endLimit: number | null): GripRange {
    const value = gripValue(kind, clip);
    switch (kind) {
        case 'start':
            return { value, min: 0, max: Math.max(value, clip.endBeat - MIN_CLIP_BEATS) };
        case 'end': {
            const limit = Math.min(clip.startBeat + MAX_TRIM_BEATS, endLimit ?? Infinity);
            return { value, min: Math.min(value, clip.startBeat + MIN_CLIP_BEATS), max: Math.max(value, limit) };
        }
        case 'fadeIn':
        case 'fadeOut':
            return { value, min: 0, max: Math.max(value, (clip.endBeat - clip.startBeat) / 2) };
    }
}

/** The step nearest to `value`, counted from the range's minimum, held inside the range. */
export function snapGripValue(value: number, { min, max }: GripRange): number {
    const steps = Math.round((value - min) / GRIP_STEP_BEATS);
    const snapped = Number((min + steps * GRIP_STEP_BEATS).toPrecision(12));
    return Math.max(min, Math.min(max, snapped));
}

/** Where a key takes a grip, or null for a key that is not the grip's. */
export function keyedGripValue(key: string, coarse: boolean, range: GripRange): number | null {
    if (key === 'Home') {
        return range.min;
    }
    if (key === 'End') {
        return range.max;
    }
    let step = GRIP_STEP_BEATS;
    if (coarse) {
        step = COARSE_STEP_BEATS;
    }
    if (key === 'ArrowLeft' || key === 'ArrowDown') {
        return snapGripValue(range.value - step, range);
    }
    if (key === 'ArrowRight' || key === 'ArrowUp') {
        return snapGripValue(range.value + step, range);
    }
    return null;
}

export function gripAction(kind: GripKind, clip: Clip, value: number): AppAction {
    if (kind === 'start') {
        return { type: 'trimClipStart', payload: { clipId: clip.id, newStartBeat: value } };
    }
    if (kind === 'end') {
        return { type: 'trimClipEnd', payload: { clipId: clip.id, newEndBeat: value } };
    }
    const faded = previewFade(kind, clip, value);
    return {
        type: 'setClipFade',
        payload: {
            clipId: clip.id,
            fadeInBeats: faded.fadeInBeats,
            fadeOutBeats: faded.fadeOutBeats,
            expectedFadeInBeats: clip.fadeInBeats,
            expectedFadeOutBeats: clip.fadeOutBeats,
        },
    };
}

/** The clip as a fade edit would leave it; a trim is not previewed on the wave. */
export function previewFade(kind: GripKind, clip: Clip, value: number): Clip {
    if (value === gripValue(kind, clip)) {
        return clip;
    }
    if (kind === 'fadeIn') {
        return stripPartialFadeEndpoints({ ...clip, fadeInBeats: value }, { fadeIn: true, fadeOut: false });
    }
    if (kind === 'fadeOut') {
        return stripPartialFadeEndpoints({ ...clip, fadeOutBeats: value }, { fadeIn: false, fadeOut: true });
    }
    return clip;
}

type GripPlace = { clip: Clip; beatWidth: number; layout: WaveformLayout };

export type GripWarp = {
    enabled: boolean;
    markers: Parameters<WaveformTimeline['placeMarkers']>[0];
    timeline: WaveformTimeline;
};

/**
 * How far past its drawn box a grip takes a press. Not at all where that margin would cover any of a
 * warp marker's own reach, so the press and the double-click there are the marker's.
 */
export function gripPressReach(rect: GripRect, warp: GripWarp, beatWidth: number): number {
    if (!warp.enabled) {
        return GRIP_REACH;
    }
    const from = rect.left - GRIP_REACH - MARKER_REACH;
    const to = rect.left + rect.width + GRIP_REACH + MARKER_REACH;
    const near = warp.timeline
        .placeMarkers(warp.markers, from / beatWidth, to / beatWidth)
        .some(({ beat }) => beat * beatWidth > from && beat * beatWidth < to);
    if (near) {
        return 0;
    }
    return GRIP_REACH;
}

/** The drawn box of a grip, in pixels of beat space. */
export function gripRect(kind: GripKind, { clip, beatWidth, layout }: GripPlace): GripRect {
    const fadeSquare = (beat: number): GripRect => ({
        // Held at song beat 0, left of which the layer cuts off.
        left: Math.max(0, beat * beatWidth - FADE_GRIP_SIZE / 2),
        top: layout.middle - layout.halfLevel - FADE_GRIP_SIZE / 2,
        width: FADE_GRIP_SIZE,
        height: FADE_GRIP_SIZE,
    });
    const edge = (left: number): GripRect => ({
        left,
        top: layout.middle - EDGE_GRIP_HEIGHT / 2,
        width: EDGE_GRIP_WIDTH,
        height: EDGE_GRIP_HEIGHT,
    });

    switch (kind) {
        case 'start':
            return edge(clip.startBeat * beatWidth);
        case 'end':
            return edge(clip.endBeat * beatWidth - EDGE_GRIP_WIDTH);
        case 'fadeIn':
            return fadeSquare(clip.startBeat + clip.fadeInBeats);
        case 'fadeOut':
            return fadeSquare(clip.endBeat - clip.fadeOutBeats);
    }
}

/** The grip whose box is closest to a point. */
export function nearestGrip(point: { x: number; y: number }, place: GripPlace): GripKind {
    const distanceTo = (kind: GripKind): number => {
        const { left, top, width, height } = gripRect(kind, place);
        const across = Math.max(left - point.x, 0, point.x - left - width);
        const down = Math.max(top - point.y, 0, point.y - top - height);
        return Math.hypot(across, down);
    };
    return GRIP_KINDS.reduce((nearest, kind) => {
        if (distanceTo(kind) < distanceTo(nearest)) {
            return kind;
        }
        return nearest;
    });
}

export function formatBeats(beats: number): string {
    const rounded = Number(beats.toFixed(2));
    if (rounded === 1) {
        return '1 beat';
    }
    return `${rounded} beats`;
}

/** A position written `17.1` or `17.1.240`, as it is said. */
export function spokenPosition(position: string): string {
    const [bar, beat, tick] = position.split('.');
    const spoken = `bar ${bar}, beat ${beat}`;
    if (tick === undefined) {
        return spoken;
    }
    return `${spoken}, tick ${Number(tick)}`;
}

function measureLabel(text: string): number {
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) {
        return 0;
    }
    ctx.font = canvasFont({ family: 'sans', sizePx: 11 });
    return ctx.measureText(text).width + LABEL_PADDING * 2;
}

type FadeLabel = {
    kind: 'fadeIn' | 'fadeOut';
    text: string;
    /** Where the label is placed: the left edge of a fade in's, the right edge of a fade out's. */
    anchor: number;
    /** The measured box, only for telling whether both labels fit. */
    left: number;
    width: number;
};

function fadeLabel(kind: 'fadeIn' | 'fadeOut', place: GripPlace): FadeLabel | null {
    const beats = gripValue(kind, place.clip);
    if (!(beats > 0)) {
        return null;
    }
    const square = gripRect(kind, place);
    let text = `Fade in ${formatBeats(beats)}`;
    if (kind === 'fadeOut') {
        text = `Fade out ${formatBeats(beats)}`;
    }
    const width = measureLabel(text);
    let anchor = square.left + square.width + LABEL_GAP;
    let left = anchor;
    if (kind === 'fadeOut') {
        anchor = square.left - LABEL_GAP;
        left = anchor - width;
    }
    return { kind, text, anchor, left, width };
}

/** The fade labels with room: one that would touch the other label or the other square is left out. */
export function fadeLabels(place: GripPlace, _fontRevision: number): FadeLabel[] {
    const fadeIn = fadeLabel('fadeIn', place);
    const fadeOut = fadeLabel('fadeOut', place);
    // Where a side has no label, its square still takes room.
    const inBox = fadeIn ?? gripRect('fadeIn', place);
    const outBox = fadeOut ?? gripRect('fadeOut', place);
    if (inBox.left + inBox.width >= outBox.left) {
        return [];
    }
    return [fadeIn, fadeOut].filter((label) => label !== null);
}
