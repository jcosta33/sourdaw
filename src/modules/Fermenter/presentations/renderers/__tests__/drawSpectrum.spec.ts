import { describe, expect, it } from 'vitest';

import { drawSpectrum, type SpectrumPicture, type SpectrumPictureContext } from '../drawSpectrum';

type Call = readonly [name: string, ...args: unknown[]];

function recordingContext(): { context: SpectrumPictureContext; calls: Call[] } {
    const calls: Call[] = [];
    const record =
        (name: string) =>
        (...args: unknown[]): void => {
            calls.push([name, ...args]);
        };
    const context: SpectrumPictureContext = {
        setTransform: record('setTransform'),
        clearRect: record('clearRect'),
        save: record('save'),
        restore: record('restore'),
        beginPath: record('beginPath'),
        rect: record('rect'),
        clip: record('clip'),
        moveTo: record('moveTo'),
        lineTo: record('lineTo'),
        closePath: record('closePath'),
        fill: record('fill'),
        stroke: record('stroke'),
        fillStyle: '',
        strokeStyle: '',
        globalAlpha: 1,
        lineWidth: 1,
        lineJoin: 'miter',
    };
    return { context, calls };
}

/** A plot from x 52 to 452 and from y 12 to 192, with an axis of two decades. */
const PICTURE: SpectrumPicture = {
    width: 452,
    height: 214,
    pixelRatio: 2,
    levels: null,
    sampleRate: 8000,
    axis: { lowestHz: 100, highestHz: 10_000 },
    stroke: 'line',
    grid: 'grid',
    fill: true,
};

function draw(overrides: Partial<SpectrumPicture>): Call[] {
    const { context, calls } = recordingContext();
    drawSpectrum(context, { ...PICTURE, ...overrides });
    return calls;
}

/** The points of the last path traced, which is the line itself where there is one. */
function lastPath(calls: Call[]): number[][] {
    const start = calls.map(([name]) => name).lastIndexOf('beginPath');
    return calls
        .slice(start)
        .filter(([name]) => name === 'moveTo' || name === 'lineTo')
        .map(([, x, y]) => [Math.round(Number(x)), Math.round(Number(y))]);
}

describe('drawSpectrum', () => {
    it('draws only the grid without sound: 100 Hz, 1 kHz, 10 kHz and 0, -30, -60 dB', () => {
        const calls = draw({});

        expect(calls[0]).toEqual(['setTransform', 2, 0, 0, 2, 0, 0]);
        expect(lastPath(calls)).toEqual([
            [52, 12],
            [52, 192],
            [252, 12],
            [252, 192],
            [452, 12],
            [452, 192],
            [52, 12],
            [452, 12],
            [52, 72],
            [452, 72],
            [52, 132],
            [452, 132],
        ]);
        expect(calls.filter(([name]) => name === 'fill')).toHaveLength(0);
    });

    it('leaves out the frequency lines the axis does not reach', () => {
        const uprights = lastPath(draw({ axis: { lowestHz: 375, highestHz: 4000 } })).filter(([, y]) => y === 192);

        expect(uprights).toHaveLength(1);
    });

    it('places each step above 0 Hz by its frequency and its level', () => {
        // Four steps of 1000 Hz each from 0 Hz, up to half of 8000 Hz.
        const levels = Float32Array.of(0, 0, -45, -Infinity);

        expect(lastPath(draw({ levels }))).toEqual([
            [252, 12],
            [312, 102],
            [347, 192],
        ]);
    });

    it('draws the loudest of the steps that share a pixel column', () => {
        // 4000 steps of 1 Hz each, many to a column towards the right.
        const levels = new Float32Array(4000).fill(-60);
        levels[3001] = -30;

        const line = lastPath(draw({ levels, sampleRate: 8000 }));

        expect(Math.min(...line.map(([, y]) => y!))).toBe(72);
        expect(line.filter(([, y]) => y === 72)).toHaveLength(1);
        expect(line.length).toBeLessThanOrEqual(446);
    });

    it('holds a level above full scale at the top of the plot', () => {
        const levels = Float32Array.of(0, 12, 12, 12);

        expect(lastPath(draw({ levels })).map(([, y]) => y)).toEqual([12, 12, 12]);
    });

    it('fills under the line quietly, and not at all where fill is off', () => {
        const levels = Float32Array.of(0, -10, -20, -30);

        expect(draw({ levels }).filter(([name]) => name === 'fill')).toHaveLength(1);
        expect(draw({ levels, fill: false }).filter(([name]) => name === 'fill')).toHaveLength(0);
    });
});
