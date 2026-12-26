import { describe, expect, it, vi } from 'vitest';

import {
    drawEffectPicture,
    effectPlot,
    type EffectFrame,
    type EffectPictureContext,
    type EffectPictureShapes,
} from '../drawEffectPicture';

function recordingContext() {
    const strokes: string[] = [];
    /** Whether each stroke was dashed, in the order drawn. */
    const dashes: boolean[] = [];
    let dash: number[] = [];
    const context = {
        setTransform: vi.fn(),
        clearRect: vi.fn(),
        save: vi.fn(),
        restore: vi.fn(),
        beginPath: vi.fn(),
        rect: vi.fn(),
        clip: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        arc: vi.fn(),
        fill: vi.fn(),
        stroke: vi.fn(() => {
            strokes.push(String(context.strokeStyle));
            dashes.push(dash.length > 0);
        }),
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 0,
        lineJoin: 'miter',
        setLineDash: vi.fn((segments: number[]) => {
            dash = segments;
        }),
    } satisfies EffectPictureContext;
    return { context, strokes, dashes };
}

const FRAME: EffectFrame = {
    width: 400,
    height: 228,
    pixelRatio: 2,
    accent: 'accent',
    reference: 'reference',
    grid: 'grid',
};

const SHAPES: EffectPictureShapes = {
    grid: { across: [0.5], up: [] },
    lines: [
        {
            points: [
                { x: 0, y: 0 },
                { x: 1, y: 1 },
            ],
            reference: true,
        },
        { points: [{ x: 0.25, y: 0.5 }], reference: false },
    ],
    pulses: [{ x: 0, y: 1 }],
    dot: { x: 0.5, y: 0.25 },
    quiet: false,
};

describe('drawEffectPicture', () => {
    it('keeps the plot below labels that take a second line', () => {
        expect(effectPlot(228, 0)).toEqual({ top: 28, bottom: 208 });
        expect(effectPlot(228, 37)).toEqual({ top: 42, bottom: 208 });
    });

    it('draws grid, reference line, line and pulses in that order, and the dot on top', () => {
        const { context, strokes } = recordingContext();

        drawEffectPicture(context, SHAPES, FRAME);

        expect(strokes).toEqual(['grid', 'reference', 'accent', 'accent']);
        expect(context.setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0);
        expect(context.moveTo).toHaveBeenCalledWith(100, 118);
        expect(context.arc).toHaveBeenCalledWith(200, 163, 4, 0, Math.PI * 2);
    });

    it('draws the line, the pulses and the dot of a quiet picture in the reference colour', () => {
        const { context, strokes } = recordingContext();

        drawEffectPicture(context, { ...SHAPES, quiet: true }, FRAME);

        expect(strokes).toEqual(['grid', 'reference', 'reference', 'reference']);
        expect(context.fillStyle).toBe('reference');
    });

    it('draws the dot of a picture that is not quiet in the device colour', () => {
        const { context } = recordingContext();

        drawEffectPicture(context, SHAPES, FRAME);

        expect(context.fillStyle).toBe('accent');
    });

    // Grid, the second side, the first side, the pulses.
    it.each([
        [true, [false, true, false, false]],
        [false, [false, false, false, false]],
    ])('dashes the second side’s line only in a quiet picture (quiet %s)', (quiet, expected) => {
        const { context, dashes } = recordingContext();
        const [first, second] = SHAPES.lines;

        drawEffectPicture(context, { ...SHAPES, quiet, lines: [{ ...first!, secondSide: true }, second!] }, FRAME);

        expect(dashes).toEqual(expected);
    });

    // The compressor's dot stands on an edge with its threshold at either end of the range.
    it.each([
        [0, 4],
        [1, 396],
    ])('keeps a dot at the edge %s of the picture whole on it', (x, drawnAt) => {
        const { context } = recordingContext();

        drawEffectPicture(context, { ...SHAPES, dot: { x, y: 0.25 } }, FRAME);

        expect(context.arc).toHaveBeenCalledWith(drawnAt, 163, 4, 0, Math.PI * 2);
    });

    it('keeps a pulse at the edge whole on the picture', () => {
        const { context } = recordingContext();

        drawEffectPicture(context, SHAPES, FRAME);

        expect(context.moveTo).toHaveBeenCalledWith(1.5, 208);
        expect(context.lineTo).toHaveBeenCalledWith(1.5, 28);
    });

    it('draws below the labels’ foot when the frame gives one', () => {
        const { context } = recordingContext();

        drawEffectPicture(context, SHAPES, { ...FRAME, headerFoot: 37 });

        expect(context.rect).toHaveBeenCalledWith(0, 42, 400, 166);
    });

    it('draws between the margins it is given, in place of the bands for labels and axis', () => {
        const { context } = recordingContext();

        drawEffectPicture(context, SHAPES, { ...FRAME, margins: { top: 2, foot: 4 } });

        expect(context.rect).toHaveBeenCalledWith(0, 2, 400, 222);
    });

    it('draws a dot for each handle, whole at either edge', () => {
        const { context } = recordingContext();
        const handles = [
            { name: 'Low', x: 0, y: 0.5 },
            { name: 'Mid', x: 0.5, y: 1 },
            { name: 'High', x: 1, y: 0 },
        ];

        drawEffectPicture(context, { ...SHAPES, dot: null, handles }, FRAME);

        expect(context.arc.mock.calls.map(([x, y]) => [x, y])).toEqual([
            [4, 118],
            [200, 28],
            [396, 208],
        ]);
    });

    it('draws a quiet picture’s handles in the reference colour', () => {
        const { context } = recordingContext();
        const handles = [{ name: 'Mid', x: 0.5, y: 0.5 }];

        drawEffectPicture(context, { ...SHAPES, dot: null, handles, quiet: true }, FRAME);

        expect(context.fillStyle).toBe('reference');
    });
});
