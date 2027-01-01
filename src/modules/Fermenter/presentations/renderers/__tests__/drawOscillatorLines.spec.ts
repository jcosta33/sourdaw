import { describe, expect, it } from 'vitest';

import { DEFAULT_PATCH, type FermenterPatch } from '../../../models/FermenterPatch';
import { fermenterWaveLines } from '../../../models/FermenterWaveLines';
import { drawOscillatorLines, type OscillatorPictureContext } from '../drawOscillatorLines';

const EXTREME_FM = {
    oscEngine: 2,
    fmFeedback: 1,
    fmModAmount: 4,
    fmRatio1: 16,
    fmRatio2: 11.5,
    fmLevel1: 1,
    fmLevel2: 1,
    fmLevel3: 1,
    fmLevel4: 1,
} satisfies Partial<FermenterPatch>;

const EXTREME_ADDITIVE = {
    oscEngine: 5,
    additivePartials: 64,
    additiveTilt: 12,
    additiveInharm: 0.1,
    warpMode: 6,
    warpAmount: 1,
} satisfies Partial<FermenterPatch>;

type Point = [number, number];

type Operation = {
    kind: 'fill' | 'stroke';
    path: Point[];
    style: string;
    alpha: number;
    lineWidth: number;
};

function solid(paint: OscillatorPictureContext['fillStyle']): string {
    if (typeof paint !== 'string') {
        throw new TypeError('Expected a solid colour');
    }
    return paint;
}

/** Records each painted path with the paint it had at that moment. */
function recordingContext() {
    const operations: Operation[] = [];
    const transforms: number[][] = [];
    let path: Point[] = [];

    function paint(kind: Operation['kind']): void {
        const style = solid(kind === 'fill' ? context.fillStyle : context.strokeStyle);
        operations.push({ kind, path: [...path], style, alpha: context.globalAlpha, lineWidth: context.lineWidth });
    }

    const context: OscillatorPictureContext = {
        fillStyle: '',
        strokeStyle: '',
        globalAlpha: 1,
        lineWidth: 1,
        lineJoin: 'miter',
        setTransform: (...matrix: unknown[]) => {
            transforms.push(matrix.map(Number));
        },
        clearRect: () => {},
        beginPath: () => {
            path = [];
        },
        moveTo: (x: number, y: number) => {
            path.push([x, y]);
        },
        lineTo: (x: number, y: number) => {
            path.push([x, y]);
        },
        closePath: () => {},
        fill: () => paint('fill'),
        stroke: () => paint('stroke'),
    };

    return { context, operations, transforms };
}

/** Fifteen lines of 15 samples, so that one sample stands on each fourteenth of a line. */
const lines = (value: number) => Array.from({ length: 15 }, () => new Float32Array(15).fill(value));

function draw(
    samples: readonly Float32Array[],
    size: { width: number; height: number; fade?: boolean; pixelRatio?: number } = { width: 760, height: 220 }
) {
    const recording = recordingContext();
    drawOscillatorLines(recording.context, {
        width: size.width,
        height: size.height,
        pixelRatio: size.pixelRatio ?? 1,
        lines: samples,
        ground: 'ground',
        stroke: 'ink',
        fade: size.fade ?? true,
    });
    return {
        ...recording,
        strokes: recording.operations.filter((operation) => operation.kind === 'stroke'),
        fills: recording.operations.filter((operation) => operation.kind === 'fill'),
    };
}

describe('drawOscillatorLines', () => {
    it('lays the lines out back to front, the front one widest and lowest', () => {
        const { strokes } = draw(lines(0));

        expect(strokes).toHaveLength(15);
        expect(strokes[0]!.path[0]).toEqual([118, 66]);
        expect(strokes[0]!.path.at(-1)).toEqual([642, 66]);
        expect(strokes[14]!.path[0]).toEqual([30, 164]);
        expect(strokes[14]!.path.at(-1)).toEqual([730, 164]);
    });

    it('raises a full sample by the height of its line, and fades it in over a fourteenth at each end', () => {
        const { strokes } = draw(lines(1));
        const front = strokes[14]!.path;

        expect(front[0]![1]).toBeCloseTo(164, 5);
        expect(front[1]![1]).toBeCloseTo(110, 5);
        expect(front[13]![1]).toBeCloseTo(110, 5);
        expect(front[14]![1]).toBeCloseTo(164, 5);
        expect(strokes[0]!.path[7]![1]).toBeCloseTo(66 - 25.2, 5);
    });

    it('stretches the lines to the picture and keeps their width', () => {
        const { strokes } = draw(lines(0), { width: 380, height: 440 });

        expect(strokes[14]!.path[0]).toEqual([15, 328]);
        expect(strokes[14]!.lineWidth).toBe(1.4);
    });

    it('draws at the pixel ratio of the screen', () => {
        const { transforms } = draw(lines(0), { width: 760, height: 220, pixelRatio: 2 });

        expect(transforms).toEqual([[2, 0, 0, 2, 0, 0]]);
    });

    it('fills the ground from each line to the bottom before stroking it, so it hides the lines behind', () => {
        const { operations } = draw(lines(0), { width: 760, height: 440 });

        expect(operations.map((operation) => operation.kind)).toEqual(
            Array.from({ length: 15 }, () => ['fill', 'stroke']).flat()
        );
        const front = operations.at(-2);
        expect(front?.style).toBe('ground');
        expect(front?.alpha).toBe(1);
        expect(front?.path.slice(-2)).toEqual([
            [730, 440],
            [30, 440],
        ]);
        expect(operations.at(-1)?.style).toBe('ink');
    });

    it('fades the lines further back, down to the faintest at the back', () => {
        const { strokes } = draw(lines(0));

        expect(strokes[0]!.alpha).toBeCloseTo(0.16, 5);
        expect(strokes[7]!.alpha).toBeCloseTo(0.16 + 0.5 ** 1.6 * 0.84, 5);
        expect(strokes[14]!.alpha).toBeCloseTo(1, 5);
    });

    it('draws every line at full strength where fading is off', () => {
        const { strokes } = draw(lines(0), { width: 760, height: 220, fade: false });

        expect(strokes.map((operation) => operation.alpha)).toEqual(Array.from({ length: 15 }, () => 1));
    });

    // 220 is the field's own height and 262 the picture's in the drawing this was laid out from.
    it.each([220, 262])('puts every point of a %spx picture where the drawing has it', (height) => {
        const samples = Array.from({ length: 15 }, (_, line) =>
            Float32Array.from({ length: 29 }, (_unused, sample) => Math.sin(line + sample * 1.7))
        );
        const scale = { x: 767 / 760, y: height / 220 };
        const drawn = samples.map((values, line) => {
            const depth = line / 14;
            const start = 118 - 88 * depth;
            const end = 642 + 88 * depth;

            return Array.from(values, (value, sample) => {
                const along = sample / 28;
                const fadeIn = Math.min(1, along / (1 / 14), (1 - along) / (1 / 14));
                const y = (66 + 98 * depth - value * (25.2 + 28.8 * depth) * fadeIn) * scale.y;

                return [(start + (end - start) * along) * scale.x, y];
            });
        });

        expect(draw(samples, { width: 767, height }).strokes.map((stroke) => stroke.path)).toEqual(drawn);
    });

    // At 150px the labels end 23px down the picture, and the keys and labels are drawn over it.
    it.each([150, 263, 600])('keeps full lines inside the picture and below the labels at %spx', (height) => {
        const half = 0.7;
        const lowest = Math.max(
            ...draw(lines(-1), { width: 700, height }).strokes.flatMap((s) => s.path.map((p) => p[1]))
        );
        const highest = Math.min(
            ...draw(lines(1), { width: 700, height }).strokes.flatMap((s) => s.path.map((p) => p[1]))
        );

        expect(lowest + half).toBeLessThanOrEqual(height);
        expect(highest - half).toBeGreaterThan(23);
    });

    // The labels end 23px down, the canvas is clipped 1px in, and a line paints 0.7px to each side.
    describe.each([120, 131, 150])('on a %spx picture', (height) => {
        it.each([
            ['FM at full modulation', EXTREME_FM],
            ['Additive folded all the way', EXTREME_ADDITIVE],
        ])('keeps every line of %s below the labels and off the bottom edge', (_name, overrides) => {
            const calculated = fermenterWaveLines({ ...DEFAULT_PATCH, ...overrides });
            const real = calculated.kind === 'calculated' ? calculated.lines : [];
            expect(real).toHaveLength(15);

            // As the patch has them, and at the highest and lowest value a line can take.
            for (const samples of [real, lines(1), lines(-1)]) {
                const ys = draw(samples, { width: 700, height }).strokes.flatMap((s) => s.path.map((p) => p[1]));

                expect(Math.min(...ys) - 0.7).toBeGreaterThan(23);
                expect(Math.max(...ys) + 0.7).toBeLessThanOrEqual(height - 1);
            }
        });
    });

    it.each([120, 131, 150, 219])('leaves the drawn margin under a full front line at %spx', (height) => {
        const front = draw(lines(-1), { width: 700, height }).strokes.at(-1);

        const heights = front?.path.map((point) => point[1]) ?? [];
        expect(Math.max(...heights)).toBeCloseTo(height - (2 * 262) / 220, 5);
    });

    it('scales the height of the lines with a short picture', () => {
        const front = draw(lines(1), { width: 760, height: 110 }).strokes.at(-1)?.path ?? [];

        // Half the field's height, so half the front line's 54 units, which are 27px here.
        expect((front[0]?.[1] ?? 0) - (front[7]?.[1] ?? 0)).toBeCloseTo(13.5, 5);
    });

    it.each([
        [120, 9],
        [131, 9],
        [150, 11],
        [220, 15],
        [262, 15],
        [600, 15],
    ])('draws %spx pictures with %s lines', (height, count) => {
        expect(draw(lines(0), { width: 700, height }).strokes).toHaveLength(count);
    });

    it('picks whole lines evenly and keeps the back and front ones', () => {
        // Each line peaks at its own sample, so a drawn path tells which line it is.
        const marked = Array.from({ length: 15 }, (_, line) => {
            const samples = new Float32Array(29);
            samples[line + 7] = 1;
            return samples;
        });

        const drawn = draw(marked, { width: 700, height: 131 }).strokes.map((stroke) => {
            const ys = stroke.path.map((point) => point[1]);
            return ys.indexOf(Math.min(...ys)) - 7;
        });

        expect(drawn).toEqual([0, 2, 4, 5, 7, 9, 11, 12, 14]);
    });
});
