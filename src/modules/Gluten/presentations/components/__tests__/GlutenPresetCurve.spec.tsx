import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { type GlutenPatch } from '../../../models/GlutenPatch';
import { GLUTEN_PRESETS } from '../../../useCases/glutenPresets';
import { GlutenPresetCurve } from '../GlutenPresetCurve';

type Point = { x: number; y: number };

function patchOf(name: string): GlutenPatch {
    const preset = GLUTEN_PRESETS.find((entry) => entry.name === name);
    if (!preset) {
        throw new Error(`no preset named ${name}`);
    }
    return preset.patch;
}

function renderCurve(patch: GlutenPatch): SVGSVGElement {
    const { container } = render(<GlutenPresetCurve patch={patch} />);
    return container.querySelector('svg')!;
}

function pointsOf(drawing: SVGSVGElement, slot: string): Point[] {
    const path = drawing.querySelector(`[data-slot="${slot}"]`)!.getAttribute('d')!;
    return Array.from(path.matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g), ([, x, y]) => ({ x: Number(x), y: Number(y) }));
}

/** Where a level of -36 to 0 dB falls across the 40px width. */
const across = (levelDb: number): number => (40 * (levelDb + 36)) / 36;

function lineHeightAt(drawing: SVGSVGElement, levelDb: number): number {
    const point = pointsOf(drawing, 'preset-curve-line').find(({ x }) => Math.abs(x - across(levelDb)) < 0.02);
    return point!.y;
}

/** How deep the wedge is at each step: it runs out along the 1:1 line and back along the curve. */
function wedgeDepths(drawing: SVGSVGElement): { x: number; depth: number }[] {
    const points = pointsOf(drawing, 'preset-curve-wedge');
    const straight = points.slice(0, points.length / 2);
    const curve = points.slice(points.length / 2).reverse();
    return straight.map(({ x, y }, index) => ({ x, depth: curve[index]!.y - y }));
}

const wedgeSize = (drawing: SVGSVGElement): number =>
    wedgeDepths(drawing).reduce((total, { depth }) => total + depth, 0);

describe('a preset curve', () => {
    // At 0 dB in: VCA 4:1 over -18, Opto at its 6:1 over -25, FET 4:1 over -20, Diode 2:1 over -16.
    it.each([
        ['Bus Glue', -13.5],
        ['Opto Vocal', -20.833],
        ['FET Vocal Bite', -15],
        ['Diode Master', -8],
    ])('ends %s at its own output for 0 dB in', (name, outputDb) => {
        const drawing = renderCurve(patchOf(name));

        expect(lineHeightAt(drawing, 0)).toBeCloseTo((-outputDb / 36) * 20, 1);
    });

    it('spans -36 to 0 dB on both axes, corner to corner below the threshold', () => {
        const drawing = renderCurve(patchOf('Bus Glue'));
        const points = pointsOf(drawing, 'preset-curve-line');

        expect(points[0]).toEqual({ x: 0, y: 20 });
        expect(points.at(-1)!.x).toBe(40);
        expect(lineHeightAt(drawing, -27)).toBeCloseTo(15, 1);
    });

    it('includes the makeup gain, and draws no wedge where the output is not below the input', () => {
        const drawing = renderCurve({ ...patchOf('Bus Glue'), makeup: 6 });

        expect(lineHeightAt(drawing, 0)).toBeCloseTo((7.5 / 36) * 20, 1);
        expect(lineHeightAt(drawing, -27)).toBeCloseTo((21 / 36) * 20, 1);
        const below = wedgeDepths(drawing).filter(({ x }) => x <= across(-24));
        expect(below.length).toBeGreaterThan(0);
        expect(below.every(({ depth }) => depth === 0)).toBe(true);
    });

    it('rests a level under -36 dB on the bottom edge', () => {
        const drawing = renderCurve({ ...patchOf('Bus Glue'), makeup: -12 });

        expect(lineHeightAt(drawing, -36)).toBe(20);
        expect(Math.max(...pointsOf(drawing, 'preset-curve-line').map(({ y }) => y))).toBe(20);
    });

    it('has no wedge under the threshold and one above it', () => {
        const depths = wedgeDepths(renderCurve(patchOf('Bus Glue')));
        const under = depths.filter(({ x }) => x < across(-21));

        expect(under.length).toBeGreaterThan(0);
        expect(under.every(({ depth }) => depth === 0)).toBe(true);
        expect(depths.at(-1)!.depth).toBeCloseTo((13.5 / 36) * 20, 1);
    });

    it('fills a larger wedge for All Buttons In than for Gentle Glue', () => {
        const hard = wedgeSize(renderCurve(patchOf('All Buttons In')));
        const gentle = wedgeSize(renderCurve(patchOf('Gentle Glue')));

        expect(hard).toBeGreaterThan(gentle);
        expect(gentle).toBeGreaterThan(0);
    });

    it('is 40 by 20, hidden from screen readers, with no frame, ground or guides', () => {
        const drawing = renderCurve(patchOf('Bus Glue'));

        expect(drawing).toHaveAttribute('aria-hidden', 'true');
        expect(drawing).toHaveAttribute('width', '40');
        expect(drawing).toHaveAttribute('height', '20');
        expect(drawing).toHaveClass('shrink-0', 'ml-auto');
        expect(Array.from(drawing.children, (child) => child.getAttribute('data-slot'))).toEqual([
            'preset-curve-wedge',
            'preset-curve-line',
        ]);
    });

    it('draws in the Gluten colour, and as a plain line under forced colours', () => {
        const drawing = renderCurve(patchOf('Bus Glue'));
        const wedge = drawing.querySelector('[data-slot="preset-curve-wedge"]');
        const line = drawing.querySelector('[data-slot="preset-curve-line"]');

        expect(wedge).toHaveClass('fill-device-gluten', 'forced-colors:fill-none');
        expect(wedge).toHaveAttribute('fill-opacity', '0.2');
        expect(line).toHaveClass('stroke-device-gluten', 'forced-colors:stroke-[CanvasText]');
        expect(line).toHaveAttribute('stroke-width', '1.2');
        expect(line).toHaveAttribute('stroke-linejoin', 'round');
        expect(line).toHaveAttribute('vector-effect', 'non-scaling-stroke');
    });
});
