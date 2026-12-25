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

/** A plot from x 46 to 446 and from y 12 to 192, with an axis of two decades. */
const PICTURE: SpectrumPicture = {
    width: 446,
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
            [46, 12],
            [46, 192],
            [246, 12],
            [246, 192],
            [446, 12],
            [446, 192],
            [46, 12],
            [446, 12],
            [46, 72],
            [446, 72],
            [46, 132],
            [446, 132],
        ]);
        expect(calls.filter(([name]) => name === 'fill')).toHaveLength(0);
    });

    it('leaves out the frequency lines the axis does not reach', () => {
        const uprights = lastPath(draw({ axis: { lowestHz: 375, highestHz: 4000 } })).filter(([, y]) => y === 192);

        expect(uprights).toHaveLength(1);
    });

    it('places each step above 0 Hz by its frequency and its level', () => {
        // Four steps of 1000 Hz each above 0 Hz.
        const levels = Float32Array.of(0, 0, -45, -90, -Infinity);

        expect(lastPath(draw({ levels }))).toEqual([
            [246, 12],
            [306, 102],
            [341, 192],
            [366, 192],
        ]);
    });

    it('holds a level above full scale at the top of the plot', () => {
        const levels = Float32Array.of(0, 12, 12, 12, 12);

        expect(lastPath(draw({ levels })).map(([, y]) => y)).toEqual([12, 12, 12, 12]);
    });

    it('fills under the line quietly, and not at all where fill is off', () => {
        const levels = Float32Array.of(0, -10, -20, -30, -40);

        expect(draw({ levels }).filter(([name]) => name === 'fill')).toHaveLength(1);
        expect(draw({ levels, fill: false }).filter(([name]) => name === 'fill')).toHaveLength(0);
    });
});
