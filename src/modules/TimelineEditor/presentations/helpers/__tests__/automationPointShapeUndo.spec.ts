import { beforeEach, describe, expect, it, vi } from 'vitest';

import { replaceAutomationLanePoints } from '#/modules/Automation/useCases';
import { pushUndoEntry } from '#/modules/Command/useCases';

import { type AutomationPoint } from '../../../models/AutomationViewTypes';
import { pushPointShapeUndo, writePointShapes } from '../automationPointShapeUndo';

const mocks = vi.hoisted(() => ({
    lanes: [] as Array<{ id: string; points: unknown[] }>,
}));

vi.mock('#/modules/Automation/stores', () => ({
    automationStore: {
        get value() {
            return { lanes: mocks.lanes };
        },
    },
}));

vi.mock('#/modules/Automation/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/useCases')>()),
    replaceAutomationLanePoints: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    pushUndoEntry: vi.fn(),
}));

const LANE_SIZE = 2000;
const EDITED = 1000;

/** A recorded-size lane whose points count how often anything asks for their identity. */
const countedLane = () => {
    const counter = { reads: 0 };
    const points = Array.from({ length: LANE_SIZE }, (_, index): AutomationPoint => ({
        get id() {
            counter.reads += 1;
            return `point-${index}`;
        },
        beat: index,
        value: 0.5,
        curve: 'exponential',
        tension: 0.5,
    }));
    mocks.lanes = [{ id: 'lane-1', points }];
    return counter;
};

const earlierShape: AutomationPoint = {
    id: `point-${EDITED}`,
    beat: EDITED,
    value: 0.5,
    curve: 'linear',
    tension: 0,
};

describe('curve edits on a long lane', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('writes one shape without ranking every other point', () => {
        const counter = countedLane();

        writePointShapes('lane-1', [earlierShape]);

        expect(replaceAutomationLanePoints).toHaveBeenCalledOnce();
        expect(counter.reads).toBeLessThan(10 * LANE_SIZE);
    });

    it('records one changed point without ranking every other point', () => {
        const counter = countedLane();

        pushPointShapeUndo('Change automation curve', 'lane-1', [earlierShape]);

        expect(pushUndoEntry).toHaveBeenCalledOnce();
        expect(counter.reads).toBeLessThan(10 * LANE_SIZE);
    });
});
