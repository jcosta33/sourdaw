import { describe, it, expect, vi, beforeEach } from 'vitest';

import { automationStore } from '#/modules/Automation/stores';
import { getAutomationValueAtBeat, type getAutomationLanes } from '#/modules/Automation/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { resolveAutomationCurveSplit } from '#/utils/resolveAutomationCurveSplit';

import { type AutomationLane, type AutomationPoint } from '../../../models/AutomationViewTypes';
import { insertAutomationPointPreservingShape } from '../automationDrag';

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));

type StoredLane = ReturnType<typeof getAutomationLanes>[number];

const makeLane = (points: AutomationPoint[]): AutomationLane => ({
    id: 'lane-1',
    trackId: 'track-1',
    parameterId: 'volume',
    parameterName: 'Volume',
    points,
    objects: [],
    visible: true,
    enabled: true,
    collapsed: false,
    minValue: 0,
    maxValue: 1,
});

const storedPoints = (): AutomationPoint[] =>
    automationStore.value?.lanes.find((lane) => lane.id === 'lane-1')?.points ?? [];

/** Beats on both sides of every insert below, including the segment ends and just past the insert. */
const PROBE_BEATS = [0, 0.5, 1, 2.25, 2.99, 3, 3.01, 4.5, 6, 7.75, 8, 9, 12];

const sampleLane = (): number[] => PROBE_BEATS.map((beat) => getAutomationValueAtBeat('lane-1', beat) ?? Number.NaN);

const expectSameSamples = (before: number[], after: number[]): void => {
    expect(after).toHaveLength(before.length);
    for (const [index, value] of after.entries()) {
        expect(value).toBeCloseTo(before[index] ?? Number.NaN, 12);
    }
};

describe('insertAutomationPointPreservingShape', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it.each<{ name: string; points: AutomationPoint[]; beat: number; inserted: Omit<AutomationPoint, 'beat' | 'id'> }>([
        {
            name: 'inside a step segment',
            points: [
                { id: 'a', beat: 0, value: 0.2, curve: 'step', tension: 0 },
                { id: 'b', beat: 8, value: 0.9, curve: 'linear', tension: 0 },
            ],
            beat: 3,
            inserted: { value: 0.2, curve: 'step', tension: 0 },
        },
        {
            name: 'inside a linear segment',
            points: [
                { id: 'a', beat: 0, value: 0.1, curve: 'linear', tension: 0 },
                { id: 'b', beat: 8, value: 0.9, curve: 'linear', tension: 0 },
            ],
            beat: 3,
            inserted: { value: expect.closeTo(0.4, 12), curve: 'linear', tension: 0 },
        },
        {
            name: 'after the last point of a lane ending on an exponential segment',
            points: [
                { id: 'a', beat: 0, value: 0.1, curve: 'exponential', tension: 0.6 },
                { id: 'b', beat: 2, value: 0.7, curve: 'exponential', tension: 0.6 },
            ],
            beat: 3,
            inserted: { value: 0.7, curve: 'exponential', tension: 0.6 },
        },
        {
            name: 'before the first point',
            points: [
                { id: 'a', beat: 4, value: 0.3, curve: 'bezier', tension: 0, cp1: { x: 0.1, y: 0.9 } },
                { id: 'b', beat: 8, value: 0.6, curve: 'linear', tension: 0 },
            ],
            beat: 3,
            inserted: { value: 0.3, curve: 'linear', tension: 0 },
        },
        {
            name: 'after the last point of a lane ending on a stairs segment',
            points: [
                { id: 'a', beat: 0, value: 0.1, curve: 'linear', tension: 0 },
                { id: 'b', beat: 2, value: 0.5, curve: 'stairs', tension: 0, stairSteps: 6 },
            ],
            beat: 3,
            inserted: { value: 0.5, curve: 'stairs', tension: 0, stairSteps: 6 },
        },
    ])('dispatches the beat $name and preserves values on both sides', ({ points, beat, inserted }) => {
        automationStore.set({ lanes: [makeLane(points)] });
        const before = sampleLane();

        expect(insertAutomationPointPreservingShape('lane-1', beat)).toBe(true);

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            {
                type: 'insertAutomationLanePoints',
                payload: {
                    laneId: 'lane-1',
                    owner: { trackId: 'track-1', parameterId: 'volume' },
                    insertion: { kind: 'split', beat },
                },
            },
            expect.objectContaining({ authorizeFirstHandler: expect.any(Function) })
        );
        expect(storedPoints()).toStrictEqual(points);
        const splitPoint = resolveAutomationCurveSplit(points, beat);
        if (splitPoint === undefined) {
            throw new Error('Expected an exact curve split');
        }
        expect(splitPoint).toStrictEqual({ beat, ...inserted });
        automationStore.set({ lanes: [makeLane([...points, splitPoint].sort((a, b) => a.beat - b.beat))] });
        expectSameSamples(before, sampleLane());
    });

    it.each<{ name: string; points: AutomationPoint[] }>([
        {
            name: 'a bezier segment with authored controls',
            points: [
                {
                    id: 'a',
                    beat: 0,
                    value: 0.1,
                    curve: 'bezier',
                    tension: 0,
                    cp1: { x: 0.2, y: 0.95 },
                    cp2: { x: 0.7, y: 0.05 },
                },
                { id: 'b', beat: 8, value: 0.9, curve: 'linear', tension: 0 },
            ],
        },
        {
            name: 'an exponential segment',
            points: [
                { id: 'a', beat: 0, value: 0.1, curve: 'exponential', tension: 0.6 },
                { id: 'b', beat: 8, value: 0.9, curve: 'linear', tension: 0 },
            ],
        },
        {
            name: 'a stairs segment',
            points: [
                { id: 'a', beat: 0, value: 0.1, curve: 'stairs', tension: 0, stairSteps: 4 },
                { id: 'b', beat: 8, value: 0.9, curve: 'linear', tension: 0 },
            ],
        },
        {
            name: 'a linear segment that a smooth segment reads as its neighbour',
            points: [
                { id: 'a', beat: 0, value: 0.1, curve: 'linear', tension: 0 },
                { id: 'b', beat: 8, value: 0.9, curve: 'smooth', tension: 0 },
                { id: 'c', beat: 12, value: 0.2, curve: 'linear', tension: 0 },
            ],
        },
    ])('refuses a point inside $name it cannot split exactly', ({ points }) => {
        automationStore.set({ lanes: [makeLane(points)] });
        const before = sampleLane();

        expect(insertAutomationPointPreservingShape('lane-1', 3)).toBe(false);

        expect(storedPoints()).toEqual(points);
        expectSameSamples(before, sampleLane());
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('refuses a linear split whose left neighbour is a smooth segment reading it', () => {
        // The smooth segment a→b takes its outgoing tangent from b's next
        // point, which a point at 6 would replace (c at 0.2 → the new 0.5).
        const points: AutomationPoint[] = [
            { id: 'a', beat: 0, value: 0.2, curve: 'smooth', tension: 0 },
            { id: 'b', beat: 4, value: 0.8, curve: 'linear', tension: 0 },
            { id: 'c', beat: 8, value: 0.2, curve: 'linear', tension: 0 },
        ];
        automationStore.set({ lanes: [makeLane(points)] });

        expect(insertAutomationPointPreservingShape('lane-1', 6)).toBe(false);

        expect(storedPoints()).toEqual(points);
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('refuses a beat that already holds a point', () => {
        const points: AutomationPoint[] = [
            { id: 'a', beat: 0, value: 0.1, curve: 'linear', tension: 0 },
            { id: 'b', beat: 8, value: 0.9, curve: 'linear', tension: 0 },
        ];
        automationStore.set({ lanes: [makeLane(points)] });

        expect(insertAutomationPointPreservingShape('lane-1', 0)).toBe(false);

        expect(storedPoints()).toEqual(points);
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('refuses an empty lane', () => {
        automationStore.set({ lanes: [makeLane([])] });

        expect(insertAutomationPointPreservingShape('lane-1', 3)).toBe(false);

        expect(storedPoints()).toEqual([]);
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('refuses a linked follower lane with a warning and dispatches nothing', () => {
        const points: AutomationPoint[] = [
            { id: 'a', beat: 0, value: 0.1, curve: 'linear', tension: 0 },
            { id: 'b', beat: 8, value: 0.9, curve: 'linear', tension: 0 },
        ];
        const follower: StoredLane = { ...makeLane(points), linkedLaneId: 'source-lane', linkScale: 1 };
        automationStore.set({ lanes: [follower] });

        expect(insertAutomationPointPreservingShape('lane-1', 3)).toBe(false);

        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('source-lane'), 'warning');
        expect(storedPoints()).toEqual(points);
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });
});
