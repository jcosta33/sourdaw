import { describe, expect, it } from 'vitest';

import {
    drawEnvelopes,
    envelopeGeometry,
    envelopeHandleAt,
    type EnvelopeContext,
    type EnvelopeFrame,
    envelopePlot,
} from '../drawEnvelopes';

const AMP = { attack: 0.01, decay: 0.2, sustain: 0.7, release: 0.3 };
const FILTER = { attack: 5, decay: 0.001, sustain: 0, release: 10 };
/** A 500 by 200 picture leaves a plot from 12 to 488 across and from 28 to 180 down. */
const PLOT = envelopePlot(500, 200);

const FRAME: EnvelopeFrame = {
    width: 500,
    height: 200,
    pixelRatio: 1,
    accent: 'accent',
    reference: 'reference',
    grid: 'grid',
    fill: true,
};

type Line = { color: string; width: number; points: [number, number][] };

function solid(paint: EnvelopeContext['fillStyle']): string {
    if (typeof paint !== 'string') {
        throw new TypeError('Expected a solid colour');
    }
    return paint;
}

/** Records the paths stroked, the fills and the dots. */
function recorder() {
    const lines: Line[] = [];
    const dots: [number, number][] = [];
    const fills: string[] = [];
    let path: [number, number][] = [];

    const context: EnvelopeContext = {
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
        closePath: () => {},
        arc: (x: number, y: number) => dots.push([x, y]),
        fill: () => fills.push(`${solid(context.fillStyle)} ${context.globalAlpha}`),
        stroke: () => lines.push({ color: solid(context.strokeStyle), width: context.lineWidth, points: path }),
    };

    return { context, lines, dots, fills };
}

describe('envelopeGeometry', () => {
    it('makes each timed stage as wide as its knob has turned, and the sustain a fixed share', () => {
        const geometry = envelopeGeometry(AMP, PLOT);
        const share = (time: number, max: number) => Math.log(time / 0.001) / Math.log(max / 0.001);

        expect(geometry.attackEnd).toBeCloseTo(12 + share(0.01, 5) * 0.28 * 476, 6);
        expect(geometry.decayEnd - geometry.attackEnd).toBeCloseTo(share(0.2, 5) * 0.28 * 476, 6);
        expect(geometry.sustainEnd - geometry.decayEnd).toBeCloseTo(0.16 * 476, 6);
        expect(geometry.releaseEnd - geometry.sustainEnd).toBeCloseTo(share(0.3, 10) * 0.28 * 476, 6);
        expect(geometry.sustainY).toBeCloseTo(180 - 0.7 * 152, 6);
    });

    it('keeps a shortest stage 6px wide and lets the longest ones fill the plot exactly', () => {
        const shortest = envelopeGeometry({ ...AMP, decay: 0.001 }, PLOT);
        expect(shortest.decayEnd - shortest.attackEnd).toBe(6);

        const longest = envelopeGeometry({ attack: 5, decay: 5, sustain: 1, release: 10 }, PLOT);
        expect(longest.releaseEnd).toBeCloseTo(488, 6);
    });
});

describe('envelopeHandleAt', () => {
    const geometry = envelopeGeometry(AMP, PLOT);

    it('takes the nearest handle within 24px', () => {
        expect(envelopeHandleAt(geometry, PLOT, geometry.attackEnd, 28 + 23)).toBe('attack');
        expect(envelopeHandleAt(geometry, PLOT, geometry.decayEnd + 10, geometry.sustainY)).toBe('decay');
        expect(envelopeHandleAt(geometry, PLOT, geometry.releaseEnd, 170)).toBe('release');
    });

    it('takes nothing further away', () => {
        expect(envelopeHandleAt(geometry, PLOT, geometry.attackEnd - 25, 28)).toBeNull();
        expect(envelopeHandleAt(geometry, PLOT, 400, 80)).toBeNull();
    });
});

describe('drawEnvelopes', () => {
    it('draws the other envelope as a thin line and the chosen one on top with a fill and three handles', () => {
        const { context, lines, dots, fills } = recorder();
        drawEnvelopes(context, { chosen: AMP, other: FILTER }, FRAME);
        const geometry = envelopeGeometry(AMP, PLOT);

        expect(lines.map(({ color, width }) => [color, width])).toEqual([
            ['grid', 1],
            ['reference', 1],
            ['accent', 1.4],
        ]);
        expect(fills[0]).toBe('accent 0.12');
        expect(dots).toEqual([
            [geometry.attackEnd, 28],
            [geometry.decayEnd, geometry.sustainY],
            [geometry.releaseEnd, 180],
        ]);
        const [, other, chosen] = lines;
        expect(chosen!.points).toContainEqual([geometry.sustainEnd, geometry.sustainY]);
        expect(other!.points.at(-1)![0]).toBeCloseTo(envelopeGeometry(FILTER, PLOT).releaseEnd, 6);
    });

    it('runs the true one-pole shape inside each timed stage, not a straight line', () => {
        const { context, lines } = recorder();
        drawEnvelopes(context, { chosen: AMP, other: FILTER }, FRAME);
        const { attackEnd, decayEnd, sustainEnd, releaseEnd } = envelopeGeometry(AMP, PLOT);
        const levelHalfway = (from: number, to: number) => {
            const point = lines[2]!.points.find(([x]) => Math.abs(x - (from + to) / 2) < 1e-6);
            return (180 - point![1]) / 152;
        };

        // Halfway through its drawn length a stage has all but a 31.6th of its way behind it.
        const left = 0.001 ** 0.5;
        expect(levelHalfway(12, attackEnd)).toBeCloseTo(1 - left, 6);
        expect(levelHalfway(attackEnd, decayEnd)).toBeCloseTo(0.7 + 0.3 * left, 6);
        expect(levelHalfway(sustainEnd, releaseEnd)).toBeCloseTo(0.7 * left, 6);
    });

    it('leaves the fill out where asked', () => {
        const { context, fills } = recorder();
        drawEnvelopes(context, { chosen: AMP, other: FILTER }, { ...FRAME, fill: false });

        expect(fills).toEqual(['accent 1', 'accent 1', 'accent 1']);
    });
});
