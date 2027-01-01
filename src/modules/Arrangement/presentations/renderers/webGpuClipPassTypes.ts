/** What the parts of the WebGPU clip pass hand each other. */

import { type ClipRenderModel, type TimelineRenderModel } from '../../models/TimelineRenderModel';

import { type ClipFade } from './clipAppearance';
import { type ClipInk, type TimelineInk, type TimelinePalette } from './timelinePalette';
import { type BeatSpan, type DeviceView, type RowGround, type TakeNameBox } from './timelineRows';
import { type QuadBatch } from './webGpuQuadBatch';

/**
 * Quads of the clip content a frame can give up, by kind. Bodies, selection, outlines, fades and
 * loop marks are not among them.
 */
export type ContentQuads = { notes: number; waveform: number; hints: number };

/** What the clips drawn so far have used of each kind, and, on a frame over its ceiling, may use. */
export type ContentPlan = { used: ContentQuads; allowed: ContentQuads | null };

export type TimelineLabel = {
    text: string;
    font: string;
    fill: string;
    xCssPx: number;
    baselineYCssPx: number;
    maxWidthCssPx: number;
};

/** Queue a label and give the width of its text in CSS px, or 0 when none was drawn. */
export type AddTimelineLabel = (label: TimelineLabel) => number;

/** The canvas in device px, and how many of them make one CSS px. */
export type FrameSize = { width: number; height: number; dpr: number };

/** What every clip of one frame is drawn with. */
export type ClipPass = {
    batch: QuadBatch;
    model: TimelineRenderModel;
    palette: TimelinePalette;
    width: number;
    dpr: number;
    view: DeviceView;
    now: number;
    addLabel: AddTimelineLabel;
    /** Peak bins merged into one waveform quad, the same for every clip of the frame. */
    binStep: number;
};

/** The track row a clip stands in, with its top and height in device px. */
export type ClipPassRow = {
    color: string;
    muted: boolean;
    ground: RowGround;
    top: number;
    height: number;
    /** The boxes behind the take names lying on the row, in device px from the highest down. */
    takeNames?: readonly TakeNameBox[];
};

/** A clip's drawn box, and `from` and `to`: its start and end in time, which its content is placed by. */
export type ClipBox = { left: number; right: number; top: number; bottom: number; from: number; to: number };

export type BoxEdges = Pick<ClipBox, 'left' | 'right' | 'top' | 'bottom'>;

/** Where the box behind a short row's name ends, in device px, and what is left of the content in it. */
export type NameVeil = { right: number; share: number };

/** One clip on the canvas, decided once before anything of it is drawn. */
export type DrawnClip = {
    clip: ClipRenderModel;
    box: ClipBox;
    ink: ClipInk;
    trackTop: number;
    trackHeight: number;
    covers: readonly BeatSpan[] | null;
    /** The ink of the row under it, and the sides it is cut down in that ink. */
    ground: TimelineInk;
    cutLeft: boolean;
    cutRight: boolean;
    fade: ClipFade;
    muted: boolean;
    selected: boolean;
    /** The width the name is fitted into, in CSS px. */
    nameRoom: number;
    /** The boxes behind take names that its content is thinned in. */
    takeNames: readonly TakeNameBox[];
    /** Set once the name is queued, where the content thins behind it. */
    veil: NameVeil | null;
};
