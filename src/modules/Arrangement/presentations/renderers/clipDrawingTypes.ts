/** What the parts of the Canvas clip drawing hand each other. */

import { type ClipRenderModel, type TimelineRenderModel } from '../../models/TimelineRenderModel';

import { type ClipFade } from './clipAppearance';
import { type BeatSpan, type RowGround, type TakeNameBox } from './timelineRows';
import { type ClipInk, type TimelineInk, type TimelinePalette } from './timelinePalette';

/** Where a frame's clips are painted, and the model they come from. */
export type ClipCanvas = {
    ctx: CanvasRenderingContext2D;
    model: TimelineRenderModel;
    /** The frame's palette; a clip painted outside a frame reads its own. */
    palette?: TimelinePalette;
};

/** The row a clip stands in, in CSS px. */
export type ClipRow = {
    trackY: number;
    trackHeight: number;
    trackMuted?: boolean;
    ground: RowGround;
    /** The boxes behind the take names lying on the row, in CSS px. */
    takeNames?: readonly TakeNameBox[];
    /** Monotonic frame clock (ms), used only for the "generating" animation. */
    now?: number;
};

/** One clip being drawn: what was decided about it before its first mark. */
export type DrawnCanvasClip = {
    ctx: CanvasRenderingContext2D;
    model: TimelineRenderModel;
    clip: ClipRenderModel;
    palette: TimelinePalette;
    ink: ClipInk;
    fade: ClipFade;
    muted: boolean;
    selected: boolean;
    /** Where it covers an earlier-drawn clip, or null when it covers none. */
    covers: readonly BeatSpan[] | null;
    /** The ink of the row under it, and the sides it is cut down in that ink. */
    ground: TimelineInk;
    cutLeft: boolean;
    cutRight: boolean;
    dpr: number;
    /** The sides it is drawn between, in device px. */
    left: number;
    right: number;
    /** The same box in CSS px. */
    x: number;
    w: number;
    top: number;
    height: number;
    trackY: number;
    trackHeight: number;
    /** Where the clip stands musically, which what is in the box keeps to. */
    musicalX: number;
    musicalW: number;
    nameRoom: number;
    /** The boxes behind take names that its content is thinned in. */
    takeNames: readonly TakeNameBox[];
    /** Where the box behind a short row's name ends, or null when the content is not thinned there. */
    veilRight: number | null;
};
