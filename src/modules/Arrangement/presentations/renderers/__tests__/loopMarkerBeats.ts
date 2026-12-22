import { vi } from 'vitest';

import { type ClipRenderModel, type TimelineRenderModel } from '../../../models/TimelineRenderModel';
import { drawClip } from '../clipDrawing';

const MARKER_STYLE = 'rgba(255, 255, 255, 0.35)';
const PIXELS_PER_BEAT = 20;

const model: TimelineRenderModel = {
    dataDirty: false,
    tracks: [],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    playheadPosition: 0,
    viewportStartBeat: 0,
    viewportEndBeat: 32,
    beatsPerPixel: 1 / PIXELS_PER_BEAT,
    pixelsPerBeat: PIXELS_PER_BEAT,
    trackHeight: 40,
    scrollY: 0,
    tempo: 120,
    timeSignatureNumerator: 4,
    timeSignatureDenominator: 4,
};

/** The timeline beats `drawClip` strokes a clip's loop markers at. */
export function loopMarkerBeats(clip: ClipRenderModel): number[] {
    const beats: number[] = [];
    let pending: number | undefined;
    const ctx = {
        strokeStyle: '',
        beginPath: vi.fn(),
        roundRect: vi.fn(),
        fill: vi.fn(),
        fillRect: vi.fn(),
        fillText: vi.fn(),
        setLineDash: vi.fn(),
        lineTo: vi.fn(),
        arc: vi.fn(),
        createLinearGradient: () => ({ addColorStop: vi.fn() }),
        moveTo: (x: number) => {
            pending = x;
        },
        stroke: () => {
            if (ctx.strokeStyle === MARKER_STYLE && pending !== undefined) {
                beats.push(pending / PIXELS_PER_BEAT);
            }
            pending = undefined;
        },
    };
    drawClip(ctx as unknown as CanvasRenderingContext2D, clip, model, 0, 40, 0);
    return beats;
}
