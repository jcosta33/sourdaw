import { describe, expect, it } from 'vitest';

import { drawWaveform, type WaveformPicture, type WaveformPictureContext } from '../drawWaveform';

type Call = readonly [name: string, ...args: unknown[]];

function draw(samples: WaveformPicture['samples']): { calls: Call[]; context: WaveformPictureContext } {
    const calls: Call[] = [];
    const record =
        (name: string) =>
        (...args: unknown[]): void => {
            calls.push([name, ...args]);
        };
    const context: WaveformPictureContext = {
        setTransform: record('setTransform'),
        clearRect: record('clearRect'),
        beginPath: record('beginPath'),
        moveTo: record('moveTo'),
        lineTo: record('lineTo'),
        stroke: record('stroke'),
        strokeStyle: '',
        lineWidth: 1,
        lineJoin: 'miter',
    };
    drawWaveform(context, { width: 200, height: 104, pixelRatio: 2, samples, stroke: 'line', zero: 'zero' });
    return { calls, context };
}

const points = (calls: Call[]) => calls.filter(([name]) => name === 'moveTo' || name === 'lineTo');

describe('drawWaveform', () => {
    it('draws only the line at zero without sound', () => {
        const { calls, context } = draw(null);

        expect(points(calls)).toEqual([
            ['moveTo', 0, 52],
            ['lineTo', 200, 52],
        ]);
        expect(context.strokeStyle).toBe('zero');
    });

    it('spreads the samples over the width, full scale at top and bottom, at 1.4px', () => {
        const { calls, context } = draw(Float32Array.of(0, 1, -1, 3, -3));

        expect(points(calls).slice(2)).toEqual([
            ['moveTo', 0, 52],
            ['lineTo', 50, 2],
            ['lineTo', 100, 102],
            ['lineTo', 150, 2],
            ['lineTo', 200, 102],
        ]);
        expect(context.strokeStyle).toBe('line');
        expect(context.lineWidth).toBe(1.4);
    });
});
