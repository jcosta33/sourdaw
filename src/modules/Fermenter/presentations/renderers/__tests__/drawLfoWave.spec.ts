import { describe, expect, it } from 'vitest';

import { drawLfoWave, type LfoContext, type LfoFrame } from '../drawLfoWave';

/** A 224 by 148 picture leaves 200 across, and a wave reaching 50 either side of its middle at 78. */
const FRAME: LfoFrame = { width: 224, height: 148, pixelRatio: 1, accent: 'accent', grid: 'grid' };

function draw(shape: number, rate: number) {
    const paths: [number, number][][] = [];
    const bands: number[][] = [];
    let path: [number, number][] = [];

    const context: LfoContext = {
        fillStyle: '',
        strokeStyle: '',
        globalAlpha: 1,
        lineWidth: 1,
        lineJoin: 'miter',
        setTransform: () => {},
        clearRect: () => {},
        beginPath: () => {
            path = [];
        },
        moveTo: (x: number, y: number) => path.push([x, y]),
        lineTo: (x: number, y: number) => path.push([x, y]),
        stroke: () => paths.push(path),
        fillRect: (...rect: number[]) => bands.push(rect),
    };
    drawLfoWave(context, { shape, rate }, FRAME);

    // The first path is the middle line.
    return { wave: paths[1], bands };
}

const levels = (wave: [number, number][]) => wave.map(([, y]) => (78 - y) / 50);

describe('drawLfoWave', () => {
    it.each([
        ['sine', 0, 1, 0],
        ['triangle', 1, 0, -1],
        ['saw', 2, -0.5, -1],
        ['square', 3, 1, 1],
    ])('draws one second of the %s as the engine plays it, from phase 0', (_name, shape, atQuarter, atStart) => {
        const wave = levels(draw(shape, 1).wave!);

        expect(wave).toHaveLength(401);
        expect(wave[0]).toBeCloseTo(atStart, 6);
        expect(wave[100]).toBeCloseTo(atQuarter, 6);
    });

    it('draws the saw rising', () => {
        const wave = levels(draw(2, 1).wave!);

        expect(wave[399]!).toBeGreaterThan(wave[1]!);
    });

    it.each([0, 1, 2, 3])('holds shape %i flat at its first value at 0 Hz', (shape) => {
        const wave = levels(draw(shape, 0).wave!);
        const first = [0, -1, -1, 1][shape]!;

        expect(Math.min(...wave)).toBeCloseTo(first, 6);
        expect(Math.max(...wave)).toBeCloseTo(first, 6);
    });

    it('draws all twenty cycles of the knob’s fastest rate as a line', () => {
        const wave = levels(draw(3, 20).wave!);
        const rises = wave.filter((level, index) => level > 0 && (wave[index - 1] ?? 0) <= 0);

        // Twenty falls back to the top, and the start of one more cycle at the second's end.
        expect(rises).toHaveLength(21);
    });

    it('draws a band over the wave’s reach from 50 Hz, and a line just below', () => {
        expect(draw(0, 49.9).bands).toEqual([]);
        expect(draw(0, 49.9).wave).toBeDefined();

        expect(draw(0, 50).bands).toEqual([[12, 28, 200, 100]]);
        expect(draw(0, 50).wave).toBeUndefined();
    });
});
