import { describe, expect, it } from 'vitest';

import {
    drawFilterCurve,
    filterAxisFrequency,
    filterAxisShare,
    type FilterPicture,
    type FilterPictureContext,
} from '../drawFilterCurve';

type Call = [string, ...unknown[]];

/** A context that records what is asked of it. */
function recorder() {
    const calls: Call[] = [];
    const record =
        (name: string) =>
        (...values: unknown[]): void => {
            calls.push([name, ...values]);
        };
    const context: FilterPictureContext = {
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
        arc: record('arc'),
        fill: record('fill'),
        stroke: record('stroke'),
        fillStyle: '',
        strokeStyle: '',
        globalAlpha: 1,
        lineWidth: 1,
        lineJoin: 'miter',
    };
    return { calls, context };
}

/** A 600 by 160 picture whose plot runs 120 px, so that 1 dB is 2 px and 0 dB stands at 80. */
const PICTURE: FilterPicture = {
    width: 600,
    height: 160,
    pixelRatio: 2,
    plot: { top: 20, bottom: 140 },
    levels: new Float32Array([0, 30, -60]),
    dot: { share: 0.5, level: 6 },
    stroke: '#9dbb9d',
    grid: '#222222',
    fill: true,
};

function draw(overrides: Partial<FilterPicture> = {}): Call[] {
    const { calls, context } = recorder();
    drawFilterCurve(context, { ...PICTURE, ...overrides });
    return calls;
}

const named = (calls: Call[], name: string): Call[] => calls.filter(([call]) => call === name);

describe('the filter picture’s frequency axis', () => {
    it('runs from 20 Hz to 20 kHz in equal decades', () => {
        expect(filterAxisShare(20)).toBe(0);
        expect(filterAxisShare(20_000)).toBeCloseTo(1, 12);
        expect(filterAxisShare(200)).toBeCloseTo(1 / 3, 12);
        expect(filterAxisFrequency(2 / 3)).toBeCloseTo(2000, 6);
    });
});

describe('drawFilterCurve', () => {
    it('lays the levels across the width, clipped to the plot rather than held to its edges', () => {
        const calls = draw();
        const clip = calls.findIndex(([name]) => name === 'clip');
        const restore = calls.findIndex(([name]) => name === 'restore');
        const points = calls.slice(clip, restore);

        expect(named(calls, 'rect')).toEqual([['rect', 0, 20, 600, 120]]);
        expect(points).toContainEqual(['moveTo', 0, 80]);
        expect(points).toContainEqual(['lineTo', 300, 20]);
        expect(points).toContainEqual(['lineTo', 600, 200]);
    });

    it('fills below the line only when asked', () => {
        // The other fill is the dot's.
        expect(named(draw(), 'fill')).toHaveLength(2);
        expect(named(draw({ fill: false }), 'fill')).toHaveLength(1);
    });

    it('draws grid and dot without a curve', () => {
        const calls = draw({ levels: null });

        expect(named(calls, 'clip')).toHaveLength(0);
        expect(named(calls, 'stroke')).toHaveLength(1);
        expect(named(calls, 'arc')).toEqual([['arc', 300, 68, 4, 0, Math.PI * 2]]);
    });

    it('draws the curve with no dot when it is given none', () => {
        const calls = draw({ dot: null });

        expect(named(calls, 'arc')).toEqual([]);
        expect(named(calls, 'stroke').length).toBeGreaterThan(1);
    });

    it('keeps the dot on the picture for a level outside the plot', () => {
        expect(named(draw({ dot: { share: 1, level: 45 } }), 'arc')[0]?.slice(1, 3)).toEqual([600, 20]);
        expect(named(draw({ dot: { share: 0, level: -90 } }), 'arc')[0]?.slice(1, 3)).toEqual([0, 140]);
    });
});
