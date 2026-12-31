import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AutomationLane, type AutomationPoint } from '../../../models/Automation';
import { type AutomationStoreState } from '../../../stores/automationStore';

const mocks = vi.hoisted(() => {
    const state: { value: AutomationStoreState | null } = { value: null };
    return {
        state,
        set: vi.fn((next: AutomationStoreState) => {
            state.value = next;
        }),
    };
});

vi.mock('../../../stores/automationStore', () => ({
    automationStore: {
        get value(): AutomationStoreState | null {
            return mocks.state.value;
        },
        set: mocks.set,
    },
}));

const { setAutomationPointTension } = await import('../setAutomationPointTension');

const near: AutomationPoint = { id: 'near', beat: 3.97, value: 0.3, curve: 'exponential', tension: 0.25 };
const low: AutomationPoint = { id: 'low', beat: 4, value: 0.25, curve: 'exponential', tension: 0.2 };
const high: AutomationPoint = { id: 'high', beat: 4, value: 0.75, curve: 's-curve', tension: -0.6 };

const lane = (points: AutomationPoint[]): AutomationLane => ({
    id: 'lane',
    trackId: 'track',
    parameterId: 'pan',
    parameterName: 'Pan',
    points,
    objects: [],
    visible: true,
    enabled: true,
    collapsed: false,
    minValue: 0,
    maxValue: 1,
});

const read = () => mocks.state.value?.lanes[0]?.points;

beforeEach(() => {
    mocks.set.mockClear();
    mocks.state.value = { lanes: [lane([near, low, high])] };
});

describe('setAutomationPointTension', () => {
    it('changes only the identified point tension and preserves its curve', () => {
        mocks.state.value = { lanes: [lane([near, low, high]), { ...lane([high]), id: 'other' }] };

        expect(setAutomationPointTension('lane', high, { expectedTension: -0.6, tension: -0.3 })).toBe(true);

        expect(read()).toEqual([near, low, { ...high, tension: -0.3 }]);
        expect(mocks.state.value?.lanes[1]?.points).toEqual([high]);
    });

    it('admits a uniquely designated legacy point without assigning an id', () => {
        const legacy: AutomationPoint = { beat: 4, value: 0.75, curve: 's-curve', tension: -0.6 };
        mocks.state.value = { lanes: [lane([legacy])] };

        expect(setAutomationPointTension('lane', legacy, { expectedTension: -0.6, tension: 0.3 })).toBe(true);
        expect(read()).toEqual([{ ...legacy, tension: 0.3 }]);
    });

    it.each([
        {
            name: 'nearby legacy points',
            points: [
                { ...high, id: undefined },
                { ...near, id: undefined },
            ],
        },
        { name: 'a modern replacement', points: [high] },
        { name: 'a different legacy designation', points: [{ ...high, id: undefined, value: 0.5 }] },
    ])('refuses $name for a captured legacy point', ({ points }) => {
        const legacy: AutomationPoint = { beat: 4, value: 0.75, curve: 's-curve', tension: -0.6 };
        mocks.state.value = { lanes: [lane(points)] };

        expect(setAutomationPointTension('lane', legacy, { expectedTension: -0.6, tension: 0.3 })).toBe(false);
        expect(read()).toEqual(points);
        expect(mocks.set).not.toHaveBeenCalled();
    });

    it.each([
        { name: 'a missing id', points: [near, low] },
        { name: 'a duplicate id', points: [high, high] },
        { name: 'a moved point', points: [{ ...high, beat: 5 }] },
    ])('refuses $name on a repeated write', ({ points }) => {
        mocks.state.value = { lanes: [lane(points)] };

        expect(setAutomationPointTension('lane', high, { expectedTension: -0.6, tension: 0.3 })).toBe(false);
        expect(read()).toEqual(points);
        expect(mocks.set).not.toHaveBeenCalled();
    });

    it('refuses a changed live tension on admission, movement and replay', () => {
        const live = { ...high, tension: 0.1 };
        mocks.state.value = { lanes: [lane([live])] };

        for (const tension of [-0.6, -0.3, 0.3]) {
            expect(setAutomationPointTension('lane', high, { expectedTension: -0.6, tension })).toBe(false);
        }
        expect(read()).toEqual([live]);
        expect(mocks.set).not.toHaveBeenCalled();
    });

    it('refuses a changed curve on admission, movement, cancellation and replay', () => {
        const live: AutomationPoint = { ...high, curve: 'linear' };
        mocks.state.value = { lanes: [lane([live])] };

        for (const tension of [-0.6, -0.3, 0.3]) {
            expect(setAutomationPointTension('lane', high, { expectedTension: -0.6, tension })).toBe(false);
        }
        expect(read()).toEqual([live]);
        expect(mocks.set).not.toHaveBeenCalled();
    });

    it('reads an unchanged tension without writing on press or release', () => {
        expect(setAutomationPointTension('lane', high, { expectedTension: -0.6, tension: -0.6 })).toBe(true);
        expect(mocks.set).not.toHaveBeenCalled();
    });

    it('refuses a linked lane', () => {
        mocks.state.value = { lanes: [{ ...lane([high]), linkedLaneId: 'source' }] };

        expect(setAutomationPointTension('lane', high, { expectedTension: -0.6, tension: 0.3 })).toBe(false);
        expect(mocks.set).not.toHaveBeenCalled();
    });
});
