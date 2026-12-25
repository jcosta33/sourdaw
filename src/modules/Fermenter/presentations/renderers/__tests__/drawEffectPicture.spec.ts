import { describe, expect, it, vi } from 'vitest';

import { drawEffectPicture, effectPlot, type EffectDrawing, type EffectPictureContext } from '../drawEffectPicture';

function recordingContext() {
    const strokes: string[] = [];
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
        stroke: vi.fn(() => strokes.push(String(context.strokeStyle))),
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 0,
        lineJoin: 'miter',
    } satisfies EffectPictureContext;
    return { context, strokes };
}

const DRAWING: EffectDrawing = {
    width: 400,
    height: 228,
    pixelRatio: 2,
    plot: effectPlot(228, 0),
    colors: { stroke: 'device', quiet: 'quiet', reference: 'reference', grid: 'grid' },
    shapes: {
        grid: { across: [0.5], up: [] },
        reference: [
            { x: 0, y: 0 },
            { x: 1, y: 1 },
        ],
        lines: [{ points: [{ x: 0.25, y: 0.5 }], quiet: true }],
        pulses: [{ x: 0, y: 1 }],
        dot: { x: 0.5, y: 0.25 },
    },
};

describe('drawEffectPicture', () => {
    it('keeps the plot below labels that take a second line', () => {
        expect(effectPlot(228, 0)).toEqual({ top: 28, bottom: 208 });
        expect(effectPlot(228, 37)).toEqual({ top: 42, bottom: 208 });
    });

    it('draws grid, reference, lines and pulses in that order, and the dot on top', () => {
        const { context, strokes } = recordingContext();

        drawEffectPicture(context, DRAWING);

        expect(strokes).toEqual(['grid', 'reference', 'quiet', 'device']);
        expect(context.setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0);
        expect(context.moveTo).toHaveBeenCalledWith(100, 118);
        expect(context.arc).toHaveBeenCalledWith(200, 163, 4, 0, Math.PI * 2);
    });

    it('keeps a pulse at the edge whole on the picture', () => {
        const { context } = recordingContext();

        drawEffectPicture(context, DRAWING);

        expect(context.moveTo).toHaveBeenCalledWith(1.5, 208);
        expect(context.lineTo).toHaveBeenCalledWith(1.5, 28);
    });
});
