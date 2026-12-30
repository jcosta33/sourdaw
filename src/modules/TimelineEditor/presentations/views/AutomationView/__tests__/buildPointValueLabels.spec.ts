import { describe, expect, it, vi } from 'vitest';

import { type AutomationPoint } from '../../../../models/AutomationViewTypes';
import { buildCurveSpan } from '../automationLaneRow/buildCurveSpan';
import { buildPointValueLabels, type LabelPoint } from '../automationLaneRow/buildPointValueLabels';

const point = (beat: number, cx: number, cy: number): LabelPoint => ({
    key: `${beat}:0`,
    beat,
    value: beat,
    cx,
    cy,
});

type BuildOptions = { formatValue?: (value: number) => string; omittedKey?: string | null };

const build = (points: LabelPoint[], { formatValue = () => '1.4 kHz', omittedKey = null }: BuildOptions = {}) =>
    buildPointValueLabels({
        points,
        width: 400,
        height: 100,
        formatValue,
        omittedKey,
        keepClear: [],
        curveSpan: () => null,
    });

const ICONS = { left: 328, right: 392, top: 4, bottom: 24 };

const buildUnderIcons = (points: LabelPoint[]) =>
    buildPointValueLabels({
        points,
        width: 400,
        height: 100,
        formatValue: () => '1.4 kHz',
        omittedKey: null,
        keepClear: [ICONS],
        curveSpan: () => null,
    });

/** A 100px lane from 20 to 5720 at 12px a beat. */
const geometry = {
    beatToX: (beat: number): number => beat * 12,
    xToBeat: (x: number): number => x / 12,
    valueToY: (value: number): number => 91 - ((value - 20) / 5700) * 82,
};

/** Labels for points on the curve they draw. */
const buildOnCurve = (points: AutomationPoint[], keepClear: (typeof ICONS)[] = []) =>
    buildPointValueLabels({
        points: points.map(({ beat, value }) => ({
            key: `${beat}:0`,
            beat,
            value,
            cx: geometry.beatToX(beat),
            cy: geometry.valueToY(value),
        })),
        width: 800,
        height: 100,
        formatValue: () => '5.2 kHz',
        omittedKey: null,
        keepClear,
        curveSpan: buildCurveSpan(points, geometry),
    });

const STEEP_RISE: AutomationPoint[] = [
    { beat: 2, value: 900, curve: 'exponential', tension: 0.5 },
    { beat: 18, value: 5200, curve: 'smooth', tension: 0.3 },
    { beat: 42, value: 1600, curve: 'linear', tension: 0 },
];

describe('buildPointValueLabels', () => {
    it('labels a peak above the point and the others below it', () => {
        const labels = build([point(0, 50, 60), point(1, 150, 40), point(2, 250, 60)]);

        expect(labels.map(({ x, y, anchor }) => ({ x, y, anchor }))).toEqual([
            { x: 50, y: 77, anchor: 'middle' },
            { x: 150, y: 32, anchor: 'middle' },
            { x: 250, y: 77, anchor: 'middle' },
        ]);
    });

    it('puts the label of a peak at the top of the lane to its left', () => {
        const labels = build([point(0, 50, 60), point(1, 150, 9), point(2, 250, 60)]);

        expect(labels[1]).toMatchObject({ x: 141, y: 13, anchor: 'end' });
    });

    it('moves a label below up to stay inside the lane while it still clears its point', () => {
        const labels = build([point(0, 50, 83.2)]);

        expect(labels[0]).toMatchObject({ x: 50, y: 97 });
    });

    it("puts a label above a point at the lane's lowest value, which has no room below", () => {
        const labels = build([point(0, 50, 91)]);

        expect(labels[0]).toMatchObject({ x: 50, y: 83 });
    });

    it('puts a label above its point when the label before it takes the place below', () => {
        const labels = build([point(0, 100, 50), point(1, 130, 50), point(2, 200, 50)]);

        expect(labels.map((label) => label.y)).toEqual([67, 42, 67]);
    });

    it('keeps a label inside the lane by putting it beside its point at either edge', () => {
        const labels = build([point(0, 5, 50), point(1, 200, 50), point(2, 395, 50)]);

        expect(labels.map(({ x, anchor }) => ({ x, anchor }))).toEqual([
            { x: 14, anchor: 'start' },
            { x: 200, anchor: 'middle' },
            { x: 386, anchor: 'end' },
        ]);
    });

    it('asks about the curve a bounded number of times when 2000 crowded points find no place', () => {
        const curveSpan = vi.fn(() => ({ top: 0, bottom: 100 }));
        const formatValue = vi.fn(() => '1.4 kHz');

        const labels = buildPointValueLabels({
            points: Array.from({ length: 2000 }, (_, index) => point(index, index * 0.4, 50)),
            width: 800,
            height: 100,
            formatValue,
            omittedKey: null,
            keepClear: [],
            curveSpan,
        });

        // Three points tried in each 12px of the width, and five places at most for each.
        const mostTries = 3 * Math.ceil(800 / 12);
        expect(labels).toEqual([]);
        expect(curveSpan.mock.calls.length).toBeGreaterThan(0);
        expect(formatValue.mock.calls.length).toBeLessThanOrEqual(mostTries);
        expect(curveSpan.mock.calls.length).toBeLessThanOrEqual(5 * mostTries);
    });

    it('tries three points that find no place, then none until 12px after the first of them', () => {
        const formatValue = vi.fn(() => 'wider than the lane '.repeat(5));

        build(
            [point(0, 100, 50), point(1, 103, 50), point(2, 106, 50), point(3, 109, 50), point(4, 112, 50)],
            { formatValue }
        );

        expect(formatValue.mock.calls).toEqual([[0], [1], [2], [4]]);
    });

    it('tries no point within 12px of a placed label', () => {
        const formatValue = vi.fn((value: number) => (value === 0 ? 'wider than the lane '.repeat(5) : '1'));

        const labels = build([point(0, 100, 50), point(1, 108, 50), point(2, 112, 50), point(3, 120, 50)], {
            formatValue,
        });

        expect(formatValue.mock.calls).toEqual([[0], [1], [3]]);
        expect(labels.map((label) => label.beat)).toEqual([1, 3]);
    });

    it('labels a point within 12px of one that found no place', () => {
        const labels = buildUnderIcons([point(0, 360, 9), point(1, 370, 50)]);

        expect(labels.map((label) => label.beat)).toEqual([1]);
    });

    it('labels the second value of a jump on one beat when the first has no place', () => {
        const labels = buildUnderIcons([point(30, 360, 9), { ...point(30, 360, 60), key: '30:1' }]);

        expect(labels.map(({ key, y }) => ({ key, y }))).toEqual([{ key: '30:1', y: 77 }]);
    });

    it('labels two points 14px apart when one label stands above and the other below', () => {
        const labels = build([point(0, 50, 60), point(1, 150, 40), point(2, 164, 60)]);

        expect(labels.map((label) => label.beat)).toEqual([0, 1, 2]);
    });

    it('gives the omitted point no room, so the label beside it stays', () => {
        const labels = build([point(0, 100, 50), point(1, 120, 50)], { omittedKey: '0:0' });

        expect(labels.map((label) => label.beat)).toEqual([1]);
    });

    it('still counts the omitted point as a neighbour when finding a peak', () => {
        const labels = build([point(0, 50, 70), point(1, 150, 40), point(2, 250, 60)], { omittedKey: '2:0' });

        expect(labels.map((label) => label.beat)).toEqual([0, 1]);
        expect(labels[1]).toMatchObject({ y: 32 });
    });

    it('moves the label of a peak under a covered area below its point', () => {
        const labels = buildUnderIcons([point(0, 250, 60), point(1, 360, 17), point(2, 390, 60)]);

        expect(labels.find((label) => label.beat === 1)).toMatchObject({ x: 360, y: 34, anchor: 'middle' });
    });

    it('keeps the label of a peak at the same height elsewhere on its left', () => {
        const labels = buildUnderIcons([point(0, 50, 60), point(1, 150, 17), point(2, 250, 60)]);

        expect(labels.find((label) => label.beat === 1)).toMatchObject({ x: 141, y: 21, anchor: 'end' });
    });

    it('leaves out a label that has no free place', () => {
        const labels = buildUnderIcons([point(0, 360, 9)]);

        expect(labels).toEqual([]);
    });

    it('labels a low point reached by a step below it', () => {
        const labels = buildOnCurve([
            { beat: 10, value: 4200, curve: 'step', tension: 0 },
            { beat: 14, value: 560, curve: 'exponential', tension: 0.5 },
            { beat: 46, value: 900, curve: 'linear', tension: 0 },
        ]);

        expect(labels.find((label) => label.beat === 14)).toMatchObject({ x: 168, y: 97, anchor: 'middle' });
    });

    it('labels a high peak after a steep rise on its left', () => {
        const labels = buildOnCurve(STEEP_RISE);

        expect(labels.find((label) => label.beat === 18)).toMatchObject({ x: 207, anchor: 'end' });
    });

    it('leaves that peak unlabelled when its left is covered and the curve crosses every other place', () => {
        const labels = buildOnCurve(STEEP_RISE, [{ left: 150, right: 260, top: 4, bottom: 24 }]);

        expect(labels.map((label) => label.beat)).toEqual([2, 42]);
    });

    it("moves a label off a place a step's vertical line runs through", () => {
        const labels = buildOnCurve([
            { beat: 10, value: 2000, curve: 'step', tension: 0 },
            { beat: 11, value: 100, curve: 'linear', tension: 0 },
        ]);

        expect(labels[0]).toMatchObject({ x: 120, anchor: 'middle' });
        expect(labels[0]?.y).toBeCloseTo(geometry.valueToY(2000) - 8, 5);
    });

    it('keeps ordinary peaks and valleys in their preferred places', () => {
        const labels = buildOnCurve([
            { beat: 5, value: 1000, curve: 'linear', tension: 0 },
            { beat: 15, value: 4000, curve: 'linear', tension: 0 },
            { beat: 25, value: 1000, curve: 'linear', tension: 0 },
        ]);

        const low = geometry.valueToY(1000) + 17;
        const high = geometry.valueToY(4000) - 8;
        expect(labels.map((label) => label.y)).toEqual([low, high, low]);
        expect(labels.map((label) => label.anchor)).toEqual(['middle', 'middle', 'middle']);
    });

    it('gives no label to a point whose centre is above or below the lane', () => {
        const labels = build([point(0, 100, -5), point(1, 200, 104), point(2, 300, 50)]);

        expect(labels.map((label) => label.beat)).toEqual([2]);
    });
});
