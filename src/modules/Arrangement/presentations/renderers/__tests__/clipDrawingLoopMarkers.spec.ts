import { describe, expect, it, vi } from 'vitest';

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

/** The beats a clip's loop markers are stroked at. */
function markerBeats(overrides: Partial<ClipRenderModel>): number[] {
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
    const clip: ClipRenderModel = {
        id: 'clip',
        startBeat: 0,
        endBeat: 16,
        name: 'Clip',
        color: '#000',
        type: 'midi',
        muted: false,
        midiNotes: [],
        fadeInBeats: 0,
        fadeOutBeats: 0,
        loopEnabled: true,
        ...overrides,
    };
    drawClip(ctx as unknown as CanvasRenderingContext2D, clip, model, 0, 40, 0);
    return beats;
}

describe('loop markers', () => {
    it.each([
        { name: 'on its head', clip: { startBeat: 8, endBeat: 20, loopLength: 4 }, expected: [12, 16] },
        {
            name: 'start trimmed by part of a loop',
            clip: { startBeat: 9, endBeat: 17, loopLength: 4, loopOriginBeat: 8 },
            expected: [12, 16],
        },
        {
            name: 'start trimmed by whole loops',
            clip: { startBeat: 16, endBeat: 24, loopLength: 4, loopOriginBeat: 8 },
            expected: [20],
        },
        {
            name: 'start extended left of the anchor',
            clip: { startBeat: 6, endBeat: 16, loopLength: 4, loopOriginBeat: 8 },
            expected: [8, 12],
        },
        {
            name: 'loop longer than what is left of a trimmed clip',
            clip: { startBeat: 9, endBeat: 13, loopLength: 4, loopOriginBeat: 8 },
            expected: [12],
        },
        { name: 'loop as long as the clip', clip: { startBeat: 8, endBeat: 12, loopLength: 4 }, expected: [] },
    ])('mark each seam of a clip with its $name', ({ clip, expected }) => {
        expect(markerBeats(clip)).toEqual(expected);
        expect(markerBeats({ ...clip, type: 'audio' })).toEqual(expected);
    });
});
