import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { type KneadClipState, type NoteBlob } from '#/modules/Knead/stores';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { drawKneadCanvas, type KneadCanvasFrame } from '../kneadCanvasRenderer';

const SANS_LIST = "'Made Up Sans', sans-serif";

describe('drawKneadCanvas fonts', () => {
    afterEach(() => {
        document.documentElement.style.removeProperty('--font-sans');
        resetResolvedTokenCache();
    });

    it('draws the empty message in the resolved app sans font, not a CSS variable', () => {
        document.documentElement.style.setProperty('--font-sans', SANS_LIST);
        resetResolvedTokenCache();
        const ctx = document.createElement('canvas').getContext('2d');
        if (!ctx) {
            throw new Error('expected the 2d canvas stub');
        }

        drawKneadCanvas(ctx, {
            width: 200,
            height: 80,
            backingWidth: 200,
            pixelsPerSecond: 100,
            window: { startSeconds: 0, endSeconds: 2 },
            kneadState: undefined,
            contour: undefined,
            hoveredBlobId: null,
            draggedBlobId: null,
            backgroundColor: '#000',
            accentColor: '#f80',
            playheadX: null,
        });

        expect(ctx.font).toBe(`500 12px ${SANS_LIST}`);
    });
});

const makeBlob = (pitchCenterCents: number, originalPitchCenterCents: number): NoteBlob => ({
    id: 'blob-1',
    startTime: 0.1,
    endTime: 0.5,
    pitchCenterCents,
    originalPitchCenterCents,
    pitchCurveCents: [],
    voicedConfidence: 0.9,
    driftPercent: 0,
    vibratoDepthPercent: 0,
    vibratoRateHz: 0,
    formantShiftCents: 0,
    gainDb: 0,
    muted: false,
});

const makeKneadState = (pitchCenterCents: number, originalPitchCenterCents: number): KneadClipState => ({
    clipId: 'clip-1',
    blobs: [makeBlob(pitchCenterCents, originalPitchCenterCents)],
    retuneSpeedMs: 25,
    toleranceCents: 0,
    toleranceTimeMs: 0,
    humanizePercent: 40,
    formantPreserve: true,
});

const makeAnalyzedFrame = (
    pixelsPerSecond: number,
    pitchCenterCents = 6900,
    originalPitchCenterCents = pitchCenterCents
): KneadCanvasFrame => {
    return {
        width: pixelsPerSecond,
        height: 240,
        backingWidth: pixelsPerSecond,
        pixelsPerSecond,
        window: { startSeconds: 0, endSeconds: 1 },
        kneadState: makeKneadState(pitchCenterCents, originalPitchCenterCents),
        contour: undefined,
        hoveredBlobId: null,
        draggedBlobId: null,
        backgroundColor: '#000',
        accentColor: '#f80',
        playheadX: null,
    };
};

const hasHorizontalLine = (
    moveTo: MockInstance<CanvasRenderingContext2D['moveTo']>,
    lineTo: MockInstance<CanvasRenderingContext2D['lineTo']>,
    y: number,
    width: number
): boolean => {
    const starts = moveTo.mock.calls.map(([x, lineY]) => ({ x: Number(x), y: Number(lineY) }));
    const ends = lineTo.mock.calls.map(([x, lineY]) => ({ x: Number(x), y: Number(lineY) }));
    return starts.some(
        (start) =>
            start.x === 0 &&
            Math.abs(start.y - y) < 1e-9 &&
            ends.some((end) => end.x === width && Math.abs(end.y - y) < 1e-9)
    );
};

describe('drawKneadCanvas pitch lane grid', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('anchors horizontal lane boundaries to semitones rather than the canvas top', () => {
        const ctx = document.createElement('canvas').getContext('2d');
        if (!ctx) {
            throw new Error('expected the 2d canvas stub');
        }
        const moveTo = vi.spyOn(ctx, 'moveTo');
        const lineTo = vi.spyOn(ctx, 'lineTo');
        const frame = makeAnalyzedFrame(300, 6910, 6910);

        drawKneadCanvas(ctx, frame);

        // 6910 cents is 10 cents above A4. A4 sits 2.4 px below the centre row
        // and its lane ends 12 px below that: 120 + 2.4 + 12 = 134.4.
        expect(hasHorizontalLine(moveTo, lineTo, 134.4, frame.width)).toBe(true);
        expect(hasHorizontalLine(moveTo, lineTo, 24, frame.width)).toBe(false);
    });
});
