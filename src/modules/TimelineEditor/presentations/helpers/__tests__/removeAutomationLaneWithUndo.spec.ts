import { afterEach, describe, expect, it, vi } from 'vitest';

import { automationStore } from '#/modules/Automation/stores';
import * as commandUseCases from '#/modules/Command/useCases';

import { removeAutomationLaneWithUndo } from '../removeAutomationLaneWithUndo';

function makeLane(id: string, parameterId: string) {
    return {
        id,
        trackId: 'track-1',
        parameterId,
        parameterName: parameterId,
        points: [
            { id: `${id}-p1`, beat: 0, value: 0.2, curve: 'linear' as const, tension: 0 },
            { id: `${id}-p2`, beat: 4, value: 0.8, curve: 'step' as const, tension: 0 },
        ],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 1,
    };
}

describe('removeAutomationLaneWithUndo', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        automationStore.set({ lanes: [] });
    });

    it('removes the lane and records one undo entry restoring the lane, its points and its lane order', () => {
        const laneA = makeLane('lane-a', 'gain');
        const laneB = makeLane('lane-b', 'pan');
        const laneC = makeLane('lane-c', 'dutch-oven-1:mix');
        automationStore.set({ lanes: [laneA, laneB, laneC] });
        const undoSpy = vi.spyOn(commandUseCases, 'pushUndoEntry').mockImplementation(() => {});

        removeAutomationLaneWithUndo('lane-b');

        expect(automationStore.value?.lanes.map((lane) => lane.id)).toEqual(['lane-a', 'lane-c']);
        expect(undoSpy).toHaveBeenCalledTimes(1);
        expect(undoSpy.mock.calls[0]?.[0]).toBe('Remove automation lane');
        const undoFn = undoSpy.mock.calls[0]?.[1] as () => void;
        const redoFn = undoSpy.mock.calls[0]?.[2] as () => void;

        undoFn();

        expect(automationStore.value?.lanes.map((lane) => lane.id)).toEqual(['lane-a', 'lane-b', 'lane-c']);
        expect(automationStore.value?.lanes[1]).toEqual(laneB);

        redoFn();

        expect(automationStore.value?.lanes.map((lane) => lane.id)).toEqual(['lane-a', 'lane-c']);
    });

    it('records no undo entry when the lane is already absent', () => {
        const laneA = makeLane('lane-a', 'gain');
        automationStore.set({ lanes: [laneA] });
        const undoSpy = vi.spyOn(commandUseCases, 'pushUndoEntry').mockImplementation(() => {});

        removeAutomationLaneWithUndo('missing-lane');

        expect(automationStore.value?.lanes).toEqual([laneA]);
        expect(undoSpy).not.toHaveBeenCalled();
    });
});
