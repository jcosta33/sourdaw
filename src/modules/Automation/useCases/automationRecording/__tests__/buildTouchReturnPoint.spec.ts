import { describe, expect, it } from 'vitest';

import { evaluateAutomationCurve } from '#/utils/automationCurve';

import { type AutomationPoint } from '../../../models/Automation';
import { buildTouchReturnPoint } from '../buildTouchReturnPoint';
import { wouldDisturbSmoothNeighbour } from '../touchReturnSmoothGuard';

function point(beat: number, value: number, curve: AutomationPoint['curve'] = 'linear'): AutomationPoint {
    return { beat, value, curve, tension: 0 };
}

describe('buildTouchReturnPoint', () => {
    it('returns nothing for a lane with no curve to return to', () => {
        expect(buildTouchReturnPoint([], 4)).toBeNull();
    });

    it('holds the first old point value before that point', () => {
        const oldLane = [point(4, 0.8), point(8, 0.2)];
        expect(buildTouchReturnPoint(oldLane, 2)).toEqual({
            beat: 2,
            value: 0.8,
            curve: 'linear',
            tension: 0,
        });
    });

    it('holds the last old point value after it', () => {
        const oldLane = [point(0, 0.2), point(4, 0.8)];
        expect(buildTouchReturnPoint(oldLane, 6)).toEqual({
            beat: 6,
            value: 0.8,
            curve: 'linear',
            tension: 0,
        });
    });

    it('holds the last old point value after a final smooth point', () => {
        const oldLane = [point(0, 0.2), point(4, 0.8, 'smooth')];
        expect(buildTouchReturnPoint(oldLane, 6)).toEqual({
            beat: 6,
            value: 0.8,
            curve: 'linear',
            tension: 0,
        });
    });

    it('re-anchors a linear segment on the value its old line reaches there', () => {
        const oldLane = [point(0, 0.2), point(12, 0.8)];
        const returned = buildTouchReturnPoint(oldLane, 3);

        expect(returned).not.toBeNull();
        expect(returned!.value).toBeCloseTo(0.35, 12);
        expect(returned!.curve).toBe('linear');
        for (const beat of [3, 4, 8, 11.9]) {
            const expected = evaluateAutomationCurve({ firstPoint: oldLane[0]!, secondPoint: oldLane[1]!, beat });
            const actual = evaluateAutomationCurve({ firstPoint: returned!, secondPoint: oldLane[1]!, beat });
            expect(actual).toBeCloseTo(expected, 10);
        }
    });

    it('keeps a step segment holding the value its old point held', () => {
        const oldLane = [point(0, 0.2, 'step'), point(12, 0.8)];
        const returned = buildTouchReturnPoint(oldLane, 3);

        expect(returned).toMatchObject({ beat: 3, value: 0.2, curve: 'step', tension: 0 });
        expect(evaluateAutomationCurve({ firstPoint: returned!, secondPoint: oldLane[1]!, beat: 8 })).toBeCloseTo(
            0.2,
            12
        );
    });

    it('keeps the old point and its outgoing shape when the return lands on that point', () => {
        const oldLane = [point(0, 0.2, 'step'), point(4, 0.5, 'linear'), point(12, 0.8)];
        expect(buildTouchReturnPoint(oldLane, 4)).toMatchObject({
            beat: 4,
            value: 0.5,
            curve: 'linear',
            tension: 0,
        });
        expect(buildTouchReturnPoint(oldLane, 7)).toMatchObject({ beat: 7, value: 0.6125, curve: 'linear' });
    });

    it('continues a bezier segment with the right-half controls of the old quad', () => {
        const oldLane: AutomationPoint[] = [
            {
                beat: 0,
                value: 0.2,
                curve: 'bezier',
                tension: 0,
                cp1: { x: 0.2, y: 0.9 },
                cp2: { x: 0.8, y: 0.1 },
            },
            point(12, 0.8),
        ];
        const returned = buildTouchReturnPoint(oldLane, 3)!;

        expect(returned.curve).toBe('bezier');
        expect(returned.cp1).toBeDefined();
        expect(returned.cp2).toBeDefined();
        for (const beat of [3, 4, 6, 9, 11.9]) {
            const expected = evaluateAutomationCurve({ firstPoint: oldLane[0]!, secondPoint: oldLane[1]!, beat });
            const actual = evaluateAutomationCurve({ firstPoint: returned, secondPoint: oldLane[1]!, beat });
            expect(Math.abs(actual - expected)).toBeLessThan(5e-6);
        }
    });

    it('does not invent a rebased shaped curve inside its segment', () => {
        const exponential: AutomationPoint = { ...point(0, 0.2, 'exponential'), tension: 0.4 };
        expect(buildTouchReturnPoint([exponential, point(12, 0.8)], 3)).toBeNull();

        const stairs: AutomationPoint = { ...point(0, 0.2, 'stairs'), stairSteps: 7 };
        expect(buildTouchReturnPoint([stairs, point(12, 0.8)], 3)).toBeNull();
    });

    it('keeps the old shape when the return lands exactly on its point', () => {
        const exponential: AutomationPoint = { ...point(0, 0.2, 'exponential'), tension: 0.4 };
        expect(buildTouchReturnPoint([exponential, point(12, 0.8)], 0)).toMatchObject({
            curve: 'exponential',
            tension: 0.4,
        });
    });

    it('keeps every shape field when the return lands on the final old point', () => {
        const last: AutomationPoint = {
            beat: 4,
            value: 0.8,
            curve: 'bezier',
            tension: 0.3,
            stairSteps: 6,
            cp1: { x: 0.2, y: 0.9 },
            cp2: { x: 0.8, y: 0.1 },
        };
        expect(buildTouchReturnPoint([point(0, 0.2), last], 4)).toEqual(last);
    });

    it('keeps a final smooth point when the return lands exactly on it', () => {
        const last = point(4, 0.8, 'smooth');
        expect(buildTouchReturnPoint([point(0, 0.2), last], 4)).toEqual(last);
    });

    it('declines a smooth interior return including an exact landing', () => {
        const smoothAtStart: AutomationPoint = { ...point(0, 0.2, 'smooth'), tension: 0.2 };
        expect(buildTouchReturnPoint([smoothAtStart, point(12, 0.8)], 3)).toBeNull();
        expect(buildTouchReturnPoint([smoothAtStart, point(12, 0.8)], 0)).toBeNull();

        const smoothNext: AutomationPoint = { ...point(4, 1, 'smooth'), tension: 0.2 };
        const oldLane = [point(0, 0.2), smoothNext, point(8, 0)];
        const candidate = buildTouchReturnPoint(oldLane, 2)!;
        expect(candidate).toMatchObject({ beat: 2, curve: 'linear' });
        expect(candidate.value).toBeCloseTo(0.6, 10);
        expect(wouldDisturbSmoothNeighbour(oldLane, candidate)).toBe(true);
    });

    it('declines when the smooth segment ending at the return would change its next point', () => {
        const oldLane: AutomationPoint[] = [{ ...point(0, 0.4, 'smooth'), tension: 0.2 }, point(4, 0.4), point(8, 1)];
        const candidate = buildTouchReturnPoint(oldLane, 6)!;
        expect(candidate).toMatchObject({ beat: 6, value: 0.7, curve: 'linear' });
        expect(wouldDisturbSmoothNeighbour(oldLane, candidate)).toBe(true);
    });

    it('allows a return whose smooth neighbours keep the value they read', () => {
        const previousSmooth: AutomationPoint[] = [
            { ...point(0, 0.4, 'smooth'), tension: 0.2 },
            point(4, 0.4),
            point(8, 0.4),
        ];
        const previousReturn = buildTouchReturnPoint(previousSmooth, 6)!;
        expect(previousReturn).toMatchObject({ beat: 6, value: 0.4, curve: 'linear' });
        expect(wouldDisturbSmoothNeighbour(previousSmooth, previousReturn)).toBe(false);

        const nextSmooth: AutomationPoint[] = [
            point(0, 0.2),
            point(4, 0.4),
            { ...point(8, 0.4, 'smooth'), tension: 0.2 },
            point(12, 0.1),
        ];
        const nextReturn = buildTouchReturnPoint(nextSmooth, 6)!;
        expect(nextReturn).toMatchObject({ beat: 6, value: 0.4, curve: 'linear' });
        expect(wouldDisturbSmoothNeighbour(nextSmooth, nextReturn)).toBe(false);
    });

    it('allows an exact landing at a final point preceded by a smooth segment', () => {
        const oldLane: AutomationPoint[] = [{ ...point(0, 1, 'smooth'), tension: 0.2 }, point(4, 1)];
        const candidate = buildTouchReturnPoint(oldLane, 4)!;
        expect(candidate).toMatchObject({ beat: 4, value: 1, curve: 'linear' });
        expect(wouldDisturbSmoothNeighbour(oldLane, candidate)).toBe(false);
    });

    it('allows an exact landing whose following smooth segment keeps its input', () => {
        const oldLane: AutomationPoint[] = [
            point(0, 0.2),
            point(4, 0.4),
            { ...point(8, 1, 'smooth'), tension: 0.2 },
            point(12, 0.1),
        ];
        const candidate = buildTouchReturnPoint(oldLane, 4)!;
        expect(candidate).toEqual(oldLane[1]);
        expect(wouldDisturbSmoothNeighbour(oldLane, candidate)).toBe(false);
    });

    it('allows a linear return whose old segment ends at a final smooth point', () => {
        const oldLane: AutomationPoint[] = [point(0, 0.2), { ...point(8, 0.8, 'smooth'), tension: 0.2 }];
        const candidate = buildTouchReturnPoint(oldLane, 6)!;
        expect(candidate).toMatchObject({ beat: 6, curve: 'linear' });
        expect(candidate.value).toBeCloseTo(0.65, 10);
        expect(wouldDisturbSmoothNeighbour(oldLane, candidate)).toBe(false);
    });

    it('judges a preceding smooth segment against the recorded sample after it', () => {
        const oldLane: AutomationPoint[] = [{ ...point(0, 0.4, 'smooth'), tension: 0.2 }, point(4, 0.4), point(8, 1)];
        const candidate = buildTouchReturnPoint(oldLane, 6)!;
        const recordedLane = [oldLane[0]!, oldLane[1]!, point(6, 0.9), oldLane[2]!];
        expect(wouldDisturbSmoothNeighbour(recordedLane, candidate)).toBe(false);
    });

    it('declines a post-merge smooth return whose recorded sample would change its input', () => {
        const oldLane: AutomationPoint[] = [
            point(0, 0.2),
            point(4, 0.4),
            { ...point(8, 0.4, 'smooth'), tension: 0 },
            point(12, 0.4),
        ];
        const candidate = buildTouchReturnPoint(oldLane, 6)!;
        const recordedLane = [...oldLane.slice(0, 2), point(6, 0.9), ...oldLane.slice(2)];
        expect(candidate.value).toBeCloseTo(0.4, 10);
        expect(wouldDisturbSmoothNeighbour(recordedLane, candidate)).toBe(true);
    });

    it('allows a post-merge preceding smooth segment whose next neighbour keeps its value', () => {
        const oldLane: AutomationPoint[] = [
            point(0, 0.2),
            { ...point(4, 0.4, 'smooth'), tension: 0.2 },
            point(6, 1),
            point(8, 1),
        ];
        const candidate = buildTouchReturnPoint(oldLane, 6)!;
        expect(candidate).toMatchObject({ beat: 6, value: 1, curve: 'linear' });

        const recordedLane = [oldLane[0]!, oldLane[1]!, point(6, 0.9), oldLane[3]!];
        expect(wouldDisturbSmoothNeighbour(recordedLane, candidate)).toBe(false);
    });

    it('declines a post-merge preceding smooth segment whose next neighbour would change', () => {
        const oldLane: AutomationPoint[] = [
            point(0, 0.2),
            { ...point(4, 0.4, 'smooth'), tension: 0.2 },
            point(6, 0.5),
            point(8, 1),
        ];
        const candidate = buildTouchReturnPoint(oldLane, 6)!;
        expect(candidate).toMatchObject({ beat: 6, value: 0.5, curve: 'linear' });

        const recordedLane = [oldLane[0]!, oldLane[1]!, point(6, 0.9), oldLane[3]!];
        expect(wouldDisturbSmoothNeighbour(recordedLane, candidate)).toBe(true);
    });

    it('allows a post-merge following smooth segment whose input keeps its value', () => {
        const oldLane: AutomationPoint[] = [
            point(0, 0.2),
            point(4, 0.4),
            { ...point(8, 0.4, 'smooth'), tension: 0.2 },
            point(12, 0.1),
        ];
        const candidate = buildTouchReturnPoint(oldLane, 6)!;
        expect(candidate.value).toBeCloseTo(0.4, 10);

        const recordedLane = [...oldLane.slice(0, 2), point(6, 0.4), ...oldLane.slice(2)];
        expect(wouldDisturbSmoothNeighbour(recordedLane, candidate)).toBe(false);
    });

    it('allows a terminal smooth return to resume the old hold', () => {
        const oldLane = [point(0, 0.2), point(4, 0.8, 'smooth')];
        const candidate = buildTouchReturnPoint(oldLane, 5)!;
        const recordedLane = [...oldLane, point(5, 0.1)];

        expect(wouldDisturbSmoothNeighbour(recordedLane, candidate)).toBe(true);
        expect(wouldDisturbSmoothNeighbour(recordedLane, candidate, 4)).toBe(false);
    });

    it('declines a smooth return when a peer point follows its beat', () => {
        const oldLane = [point(0, 0.2), point(4, 0.8, 'smooth')];
        const candidate = buildTouchReturnPoint(oldLane, 4)!;
        const recordedLane = [point(0, 0.2), point(4, 0.1), point(8, 0.5)];

        expect(candidate.curve).toBe('smooth');
        expect(wouldDisturbSmoothNeighbour(recordedLane, candidate)).toBe(true);
    });

    it('declines a return after an effective smooth point at the insertion beat', () => {
        const lane: AutomationPoint[] = [
            point(0, 0.2),
            point(4, 0.5),
            { ...point(4, 0.6, 'smooth'), tension: 0 },
            point(8, 0.8),
        ];
        expect(wouldDisturbSmoothNeighbour(lane, point(4, 0.4))).toBe(true);
        expect(wouldDisturbSmoothNeighbour(lane, point(5, 0.7))).toBe(true);
    });

    it('ignores a smooth point shadowed by a tied point at the same beat', () => {
        const tiedFollowing: AutomationPoint[] = [
            point(0, 0.2),
            point(4, 0.4),
            { ...point(8, 0.4, 'smooth'), tension: 0.2 },
            point(8, 0.9),
            point(12, 0.5),
        ];
        expect(wouldDisturbSmoothNeighbour(tiedFollowing, point(6, 0.3))).toBe(false);

        const tiedPreceding: AutomationPoint[] = [
            point(0, 0.2),
            { ...point(4, 0.4, 'smooth'), tension: 0.2 },
            point(4, 0.4),
            point(8, 0.8),
        ];
        expect(wouldDisturbSmoothNeighbour(tiedPreceding, point(6, 0.3))).toBe(false);
    });
});
