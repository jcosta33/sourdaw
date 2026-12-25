import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    pushUndoEntry: vi.fn<(label: string, undoFn: () => void, redoFn: () => void) => void>(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
    pushUndoEntry: mocks.pushUndoEntry,
}));

import { type AutomationLane } from '../../models/Automation';
import { automationStore } from '../../stores/automationStore';
import { setAutomationPointCurve } from '../automation/setAutomationPointCurve';
import { updateAutomationPoint } from '../automation/updateAutomationPoint';
import { automationDrawModeState } from '../automationDrawMode';
import { deleteSelectedPoints } from '../automationSelection/deleteSelectedPoints';
import { beginDrawSession } from '../beginDrawSession';
import { cancelDrawSession } from '../cancelDrawSession';
import { endDrawSession } from '../endDrawSession';
import { flushPendingDrawState } from '../flushPendingDrawState';
import { paintDrawPoint } from '../paintDrawPoint';

const SOURCE_LANE_ID = 'source-lane';
const FOLLOWER_LANE_ID = 'follower-lane';
const UNLINKED_LANE_ID = 'unlinked-lane';

function makeLane(overrides: Partial<AutomationLane> & { id: string }): AutomationLane {
    return {
        trackId: 'track-1',
        parameterId: 'gain',
        parameterName: 'Gain',
        points: [{ id: 'p1', beat: 4, value: 0.5, curve: 'linear', tension: 0 }],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 1,
        ...overrides,
    };
}

function getLane(laneId: string): AutomationLane {
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
    if (!lane) {
        throw new Error(`Expected lane "${laneId}"`);
    }
    return lane;
}

function linkLane(laneId: string): void {
    automationStore.set({
        lanes: (automationStore.value?.lanes ?? []).map((lane) =>
            lane.id === laneId ? { ...lane, linkedLaneId: SOURCE_LANE_ID, linkScale: 1 } : lane
        ),
    });
}

describe('linked follower direct write guards', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        automationDrawModeState.activeSession = null;
        automationStore.set({
            lanes: [
                makeLane({
                    id: SOURCE_LANE_ID,
                    parameterName: 'Source',
                    points: [
                        { id: 's1', beat: 0, value: 0.25, curve: 'linear', tension: 0 },
                        { id: 's2', beat: 8, value: 0.75, curve: 'linear', tension: 0 },
                    ],
                }),
                makeLane({
                    id: FOLLOWER_LANE_ID,
                    parameterName: 'Follower',
                    linkedLaneId: SOURCE_LANE_ID,
                    linkScale: 1,
                }),
                makeLane({ id: UNLINKED_LANE_ID, parameterName: 'Unlinked' }),
            ],
        });
    });

    afterEach(() => {
        cancelDrawSession();
        automationDrawModeState.activeSession = null;
        automationStore.set({ lanes: [] });
        vi.unstubAllGlobals();
    });

    it('beginDrawSession returns false and starts no session on a linked follower', () => {
        expect(beginDrawSession(FOLLOWER_LANE_ID, 0.25, false)).toBe(false);
        expect(automationDrawModeState.activeSession).toBeNull();

        expect(beginDrawSession(UNLINKED_LANE_ID, 0.25, false)).toBe(true);
        expect(automationDrawModeState.activeSession?.laneId).toBe(UNLINKED_LANE_ID);
    });

    it('paintDrawPoint cancels and clears the session without writing if the lane becomes linked mid-draw', () => {
        const cancelSpy = vi.fn();
        const rafSpy = vi.fn(() => 77);
        vi.stubGlobal('requestAnimationFrame', rafSpy);
        vi.stubGlobal('cancelAnimationFrame', cancelSpy);

        expect(beginDrawSession(UNLINKED_LANE_ID, 0.25, false)).toBe(true);
        paintDrawPoint(2, 0.8);
        const before = structuredClone(getLane(UNLINKED_LANE_ID).points);

        linkLane(UNLINKED_LANE_ID);
        paintDrawPoint(3, 0.2);

        expect(cancelSpy).toHaveBeenCalledWith(77);
        expect(automationDrawModeState.activeSession).toBeNull();
        expect(getLane(UNLINKED_LANE_ID).points).toEqual(before);
    });

    it('endDrawSession cancels and clears without flushing or pushing undo if linked mid-draw', () => {
        const cancelSpy = vi.fn();
        vi.stubGlobal(
            'requestAnimationFrame',
            vi.fn(() => 88)
        );
        vi.stubGlobal('cancelAnimationFrame', cancelSpy);

        expect(beginDrawSession(UNLINKED_LANE_ID, 0.25, false)).toBe(true);
        paintDrawPoint(2, 0.8);
        const before = structuredClone(getLane(UNLINKED_LANE_ID).points);

        linkLane(UNLINKED_LANE_ID);
        endDrawSession();

        expect(cancelSpy).toHaveBeenCalledWith(88);
        expect(automationDrawModeState.activeSession).toBeNull();
        expect(getLane(UNLINKED_LANE_ID).points).toEqual(before);
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
    });

    it('endDrawSession undo and redo refuse if the lane becomes linked after commit', () => {
        vi.stubGlobal(
            'requestAnimationFrame',
            vi.fn(() => 99)
        );
        vi.stubGlobal('cancelAnimationFrame', vi.fn());

        expect(beginDrawSession(UNLINKED_LANE_ID, 0.25, false)).toBe(true);
        paintDrawPoint(2, 0.8);
        endDrawSession();

        expect(mocks.pushUndoEntry).toHaveBeenCalledTimes(1);
        const [, undoFn, redoFn] = mocks.pushUndoEntry.mock.calls[0]!;
        const afterCommit = structuredClone(getLane(UNLINKED_LANE_ID).points);

        linkLane(UNLINKED_LANE_ID);
        undoFn();
        expect(getLane(UNLINKED_LANE_ID).points).toEqual(afterCommit);

        const sentinelPoints = [{ id: 'sentinel', beat: 7, value: 0.12, curve: 'linear' as const, tension: 0 }];
        automationStore.set({
            lanes: (automationStore.value?.lanes ?? []).map((lane) =>
                lane.id === UNLINKED_LANE_ID ? { ...lane, points: sentinelPoints } : lane
            ),
        });
        redoFn();
        expect(getLane(UNLINKED_LANE_ID).points).toEqual(sentinelPoints);
    });

    it('flushPendingDrawState aborts without detaching link or clobbering concurrent source edits if linked mid-draw', () => {
        const cancelSpy = vi.fn();
        vi.stubGlobal(
            'requestAnimationFrame',
            vi.fn(() => 66)
        );
        vi.stubGlobal('cancelAnimationFrame', cancelSpy);

        expect(beginDrawSession(UNLINKED_LANE_ID, 0.25, false)).toBe(true);
        paintDrawPoint(2, 0.8);

        const concurrentSourcePoints = [
            { id: 's1', beat: 0, value: 0.1, curve: 'linear' as const, tension: 0 },
            { id: 's2', beat: 8, value: 0.9, curve: 'linear' as const, tension: 0 },
        ];
        const linkedFollowerPoints = [{ id: 'p-live', beat: 4, value: 0.5, curve: 'linear' as const, tension: 0 }];
        automationStore.set({
            lanes: (automationStore.value?.lanes ?? []).map((lane) => {
                if (lane.id === SOURCE_LANE_ID) {
                    return { ...lane, points: concurrentSourcePoints };
                }
                if (lane.id === UNLINKED_LANE_ID) {
                    return {
                        ...lane,
                        points: linkedFollowerPoints,
                        linkedLaneId: SOURCE_LANE_ID,
                        linkScale: 0.5,
                    };
                }
                return lane;
            }),
        });

        flushPendingDrawState();

        expect(cancelSpy).toHaveBeenCalledWith(66);
        expect(automationDrawModeState.activeSession).toBeNull();
        expect(getLane(UNLINKED_LANE_ID).linkedLaneId).toBe(SOURCE_LANE_ID);
        expect(getLane(UNLINKED_LANE_ID).linkScale).toBe(0.5);
        expect(getLane(UNLINKED_LANE_ID).points).toEqual(linkedFollowerPoints);
        expect(getLane(SOURCE_LANE_ID).points).toEqual(concurrentSourcePoints);
    });

    it('cancelDrawSession clears pending rAF and session without restoring points if linked mid-draw', () => {
        const cancelSpy = vi.fn();
        vi.stubGlobal(
            'requestAnimationFrame',
            vi.fn(() => 55)
        );
        vi.stubGlobal('cancelAnimationFrame', cancelSpy);

        expect(beginDrawSession(UNLINKED_LANE_ID, 0.25, false)).toBe(true);
        paintDrawPoint(2, 0.8);
        const modifiedPoints = [{ id: 'p-live', beat: 2, value: 0.8, curve: 'step' as const, tension: 0 }];
        automationStore.set({
            lanes: (automationStore.value?.lanes ?? []).map((lane) =>
                lane.id === UNLINKED_LANE_ID ? { ...lane, points: modifiedPoints, linkedLaneId: SOURCE_LANE_ID } : lane
            ),
        });

        cancelDrawSession();

        expect(cancelSpy).toHaveBeenCalledWith(55);
        expect(automationDrawModeState.activeSession).toBeNull();
        expect(getLane(UNLINKED_LANE_ID).points).toEqual(modifiedPoints);
    });

    it('updateAutomationPoint returns false without mutating a linked follower', () => {
        const before = structuredClone(getLane(FOLLOWER_LANE_ID).points);

        expect(updateAutomationPoint(FOLLOWER_LANE_ID, 4, 0.9, 6, 'p1')).toBe(false);
        expect(getLane(FOLLOWER_LANE_ID).points).toEqual(before);
    });

    it('setAutomationPointCurve refuses without mutating a linked follower', () => {
        const before = structuredClone(getLane(FOLLOWER_LANE_ID).points);

        setAutomationPointCurve(FOLLOWER_LANE_ID, 4, 'exponential', 0.5);
        expect(getLane(FOLLOWER_LANE_ID).points).toEqual(before);
    });

    it('deleteSelectedPoints refuses without mutating or pushing undo on a linked follower', () => {
        const before = structuredClone(getLane(FOLLOWER_LANE_ID).points);

        deleteSelectedPoints(FOLLOWER_LANE_ID, [4]);

        expect(getLane(FOLLOWER_LANE_ID).points).toEqual(before);
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
    });

    it('deleteSelectedPoints undo and redo refuse if the lane becomes linked after commit', () => {
        deleteSelectedPoints(UNLINKED_LANE_ID, [4]);
        expect(getLane(UNLINKED_LANE_ID).points).toEqual([]);
        expect(mocks.pushUndoEntry).toHaveBeenCalledTimes(1);
        const [, undoFn, redoFn] = mocks.pushUndoEntry.mock.calls[0]!;

        linkLane(UNLINKED_LANE_ID);
        undoFn();
        expect(getLane(UNLINKED_LANE_ID).points).toEqual([]);

        const sentinelPoints = [{ id: 'sentinel', beat: 7, value: 0.12, curve: 'linear' as const, tension: 0 }];
        automationStore.set({
            lanes: (automationStore.value?.lanes ?? []).map((lane) =>
                lane.id === UNLINKED_LANE_ID ? { ...lane, points: sentinelPoints } : lane
            ),
        });
        redoFn();
        expect(getLane(UNLINKED_LANE_ID).points).toEqual(sentinelPoints);
    });
});
