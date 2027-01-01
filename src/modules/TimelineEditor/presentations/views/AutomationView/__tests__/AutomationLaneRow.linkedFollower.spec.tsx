import { type ReactElement } from 'react';

import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { automationStore } from '#/modules/Automation/stores';
import { cancelDrawSession, getAutomationValueAtBeat, type getAutomationLanes } from '#/modules/Automation/useCases';
import { undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeUserAppAction,
    redo,
    undo,
    undoRecordingSettlementPort,
    undoReplayPreparationPort,
} from '#/modules/Command/useCases';
import { defaultWorkspaceState, workspaceStore } from '#/modules/WorkspaceShell/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type AutomationLane, type AutomationPoint } from '../../../../models/AutomationViewTypes';
import { AutomationLaneRow } from '../AutomationLaneRow';

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

vi.mock('#/modules/Arrangement/presentations/views', () => ({
    TimelineLaneGrid: () => null,
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));

const SOURCE_LANE_ID = 'source-lane';
const FOLLOWER_LANE_ID = 'follower-lane';
const UNLINKED_LANE_ID = 'unlinked-lane';

const PIXELS_PER_BEAT = 20;
const CONTAINER_WIDTH = 400;
const LANE_RECT = new DOMRect(0, 0, CONTAINER_WIDTH, 100);

type StoredLane = ReturnType<typeof getAutomationLanes>[number];

function makeSourceLane(): AutomationLane {
    return {
        id: SOURCE_LANE_ID,
        trackId: 'track-1',
        parameterId: 'gain',
        parameterName: 'Source gain',
        points: [
            { id: 's1', beat: 0, value: 0.25, curve: 'linear', tension: 0 },
            { id: 's2', beat: 8, value: 0.75, curve: 'linear', tension: 0 },
        ],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 1,
    };
}

function makeFollowerLane(
    points: AutomationPoint[] = [{ id: 'f1', beat: 4, value: 0.5, curve: 'linear', tension: 0 }]
): StoredLane {
    return {
        id: FOLLOWER_LANE_ID,
        trackId: 'track-2',
        parameterId: 'gain',
        parameterName: 'Follower gain',
        points,
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        linkedLaneId: SOURCE_LANE_ID,
        linkScale: 1,
        minValue: 0,
        maxValue: 1,
    };
}

function makeUnlinkedLane(
    points: AutomationPoint[] = [{ id: 'u1', beat: 4, value: 0.5, curve: 'linear', tension: 0 }]
): AutomationLane {
    return {
        id: UNLINKED_LANE_ID,
        trackId: 'track-3',
        parameterId: 'gain',
        parameterName: 'Unlinked gain',
        points,
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 1,
    };
}

function findLane(laneId: string): StoredLane {
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
    if (!lane) {
        throw new Error(`Expected lane "${laneId}" in automationStore`);
    }
    return lane;
}

function snapshotUndo() {
    const state = undoStore.value;
    if (!state) {
        return { past: [], future: [] };
    }
    return {
        past: [...state.past],
        future: [...state.future],
    };
}

function captureFollowerInvariants(clickBeat: number) {
    const follower = findLane(FOLLOWER_LANE_ID);
    const source = findLane(SOURCE_LANE_ID);
    return {
        followerPoints: structuredClone(follower.points),
        sourcePoints: structuredClone(source.points),
        linkedLaneId: follower.linkedLaneId,
        linkScale: follower.linkScale,
        undo: snapshotUndo(),
        valueAtBeat4: getAutomationValueAtBeat(FOLLOWER_LANE_ID, 4),
        valueAtClickBeat: getAutomationValueAtBeat(FOLLOWER_LANE_ID, clickBeat),
    };
}

function expectFollowerInvariantsUnchanged(
    before: ReturnType<typeof captureFollowerInvariants>,
    clickBeat: number,
    rendered: { container: HTMLElement; rerender: (ui: ReactElement) => void },
    expectedPointCount: number
) {
    const follower = findLane(FOLLOWER_LANE_ID);
    const source = findLane(SOURCE_LANE_ID);
    rendered.rerender(
        <TooltipProvider>
            <AutomationLaneRow
                lane={follower}
                trackColor="#579aca"
                pixelsPerBeat={PIXELS_PER_BEAT}
                scrollX={0}
                containerWidth={CONTAINER_WIDTH}
            />
        </TooltipProvider>
    );
    expect(follower.points).toEqual(before.followerPoints);
    expect(source.points).toEqual(before.sourcePoints);
    expect(follower.linkedLaneId).toBe(before.linkedLaneId);
    expect(follower.linkScale).toBe(before.linkScale);
    expect(rendered.container.querySelectorAll('[data-auto-point]')).toHaveLength(expectedPointCount);
    expect(snapshotUndo()).toEqual(before.undo);
    expect(getAutomationValueAtBeat(FOLLOWER_LANE_ID, 4)).toBe(before.valueAtBeat4);
    expect(getAutomationValueAtBeat(FOLLOWER_LANE_ID, clickBeat)).toBe(before.valueAtClickBeat);
    expect(executeUserAppAction).not.toHaveBeenCalled();
}

function renderLaneRow(lane: AutomationLane) {
    const rendered = render(
        <TooltipProvider>
            <AutomationLaneRow
                lane={lane}
                trackColor="#579aca"
                pixelsPerBeat={PIXELS_PER_BEAT}
                scrollX={0}
                containerWidth={CONTAINER_WIDTH}
            />
        </TooltipProvider>
    );
    const svg = [...rendered.container.querySelectorAll('svg')].find(
        (element) => element.querySelector('rect[fill="transparent"]') !== null
    );
    if (!svg) {
        throw new Error('Expected automation curve SVG element in AutomationLaneRow');
    }
    svg.getBoundingClientRect = () => LANE_RECT;
    const laneGroup = rendered.container.firstChild as HTMLElement;
    return { ...rendered, svg, laneGroup };
}

function stubManualRaf() {
    let nextId = 1;
    const callbacks = new Map<number, FrameRequestCallback>();
    vi.stubGlobal(
        'requestAnimationFrame',
        vi.fn((callback: FrameRequestCallback) => {
            const id = nextId++;
            callbacks.set(id, callback);
            return id;
        })
    );
    vi.stubGlobal(
        'cancelAnimationFrame',
        vi.fn((id: number) => {
            callbacks.delete(id);
        })
    );
    return {
        flushAll: () => {
            act(() => {
                const pending = [...callbacks.values()];
                callbacks.clear();
                for (const callback of pending) {
                    callback(16);
                }
            });
        },
    };
}

describe('AutomationLaneRow linked follower edits', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        cancelDrawSession();
        clearUndoHistory();
        undoRecordingSettlementPort.setProvider(() => undefined);
        undoReplayPreparationPort.setProvider(() => null);
        workspaceStore.set({ ...defaultWorkspaceState, activeTool: 'select' });
        automationStore.set({
            lanes: [makeSourceLane(), makeFollowerLane(), makeUnlinkedLane()],
        });
    });

    afterEach(() => {
        fireEvent.mouseUp(window);
        cancelDrawSession();
        cleanup();
        clearUndoHistory();
        workspaceStore.set({ ...defaultWorkspaceState, activeTool: 'select' });
        automationStore.set({ lanes: [] });
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it('refuses click-to-add on empty SVG area of a linked follower', () => {
        const follower = findLane(FOLLOWER_LANE_ID);
        const before = captureFollowerInvariants(2);
        const rendered = renderLaneRow(follower);

        fireEvent.mouseDown(rendered.svg, { button: 0, clientX: 40, clientY: 30 });
        fireEvent.mouseUp(window, { clientX: 40, clientY: 30 });

        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining(SOURCE_LANE_ID), 'warning');
        expectFollowerInvariantsUnchanged(before, 2, rendered, 1);
    });

    it('refuses draw mode painting on a linked follower on mouseup and flushes nothing deferred', () => {
        const raf = stubManualRaf();
        workspaceStore.set({ ...defaultWorkspaceState, activeTool: 'draw' });
        const follower = findLane(FOLLOWER_LANE_ID);
        const before = captureFollowerInvariants(2);
        const rendered = renderLaneRow(follower);

        fireEvent.mouseDown(rendered.svg, { button: 0, clientX: 40, clientY: 30 });
        fireEvent.mouseMove(window, { clientX: 120, clientY: 20 });
        raf.flushAll();
        fireEvent.mouseUp(window, { clientX: 120, clientY: 20 });
        raf.flushAll();

        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining(SOURCE_LANE_ID), 'warning');
        expectFollowerInvariantsUnchanged(before, 2, rendered, 1);
    });

    it('refuses draw mode painting on a linked follower on Escape cancel with no deferred write', () => {
        const raf = stubManualRaf();
        workspaceStore.set({ ...defaultWorkspaceState, activeTool: 'draw' });
        const follower = findLane(FOLLOWER_LANE_ID);
        const before = captureFollowerInvariants(2);
        const rendered = renderLaneRow(follower);

        fireEvent.mouseDown(rendered.svg, { button: 0, clientX: 40, clientY: 30 });
        fireEvent.mouseMove(window, { clientX: 120, clientY: 20 });
        fireEvent.keyDown(window, { key: 'Escape' });
        raf.flushAll();

        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining(SOURCE_LANE_ID), 'warning');
        expectFollowerInvariantsUnchanged(before, 2, rendered, 1);
    });

    it('refuses dragging an existing follower-local point on mouseup', () => {
        const follower = findLane(FOLLOWER_LANE_ID);
        const before = captureFollowerInvariants(6);
        const rendered = renderLaneRow(follower);
        const pointCircle = rendered.container.querySelector('[data-auto-point] circle');
        if (!pointCircle) {
            throw new Error('Expected follower point hit target');
        }

        fireEvent.mouseDown(pointCircle, { button: 0, clientX: 80, clientY: 50 });
        fireEvent.mouseMove(window, { clientX: 120, clientY: 20 });
        fireEvent.mouseUp(window, { clientX: 120, clientY: 20 });

        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining(SOURCE_LANE_ID), 'warning');
        expectFollowerInvariantsUnchanged(before, 6, rendered, 1);
    });

    it('refuses dragging an existing follower-local point on Escape cancel', () => {
        const follower = findLane(FOLLOWER_LANE_ID);
        const before = captureFollowerInvariants(6);
        const rendered = renderLaneRow(follower);
        const pointCircle = rendered.container.querySelector('[data-auto-point] circle');
        if (!pointCircle) {
            throw new Error('Expected follower point hit target');
        }

        fireEvent.mouseDown(pointCircle, { button: 0, clientX: 80, clientY: 50 });
        fireEvent.mouseMove(window, { clientX: 120, clientY: 20 });
        fireEvent.keyDown(window, { key: 'Escape' });

        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining(SOURCE_LANE_ID), 'warning');
        expectFollowerInvariantsUnchanged(before, 6, rendered, 1);
    });

    it('refuses double-click delete on an existing follower-local point', () => {
        const follower = findLane(FOLLOWER_LANE_ID);
        const before = captureFollowerInvariants(4);
        const rendered = renderLaneRow(follower);
        const pointCircle = rendered.container.querySelector('[data-auto-point] circle');
        if (!pointCircle) {
            throw new Error('Expected follower point hit target');
        }

        fireEvent.doubleClick(pointCircle);

        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining(SOURCE_LANE_ID), 'warning');
        expectFollowerInvariantsUnchanged(before, 4, rendered, 1);
    });

    it('refuses tension handle drag on a linked follower', () => {
        automationStore.set({
            lanes: [
                makeSourceLane(),
                makeFollowerLane([
                    { id: 'f1', beat: 2, value: 0.3, curve: 'exponential', tension: 0 },
                    { id: 'f2', beat: 6, value: 0.7, curve: 'linear', tension: 0 },
                ]),
                makeUnlinkedLane(),
            ],
        });
        const follower = findLane(FOLLOWER_LANE_ID);
        const before = captureFollowerInvariants(2);
        const rendered = renderLaneRow(follower);
        const tensionCircle = rendered.container.querySelector('[data-tension-handle] circle');
        if (!tensionCircle) {
            throw new Error('Expected tension handle hit target');
        }

        fireEvent.mouseDown(tensionCircle, { button: 0, clientX: 80, clientY: 50 });
        fireEvent.mouseMove(window, { clientX: 80, clientY: 10 });
        fireEvent.mouseUp(window, { clientX: 80, clientY: 10 });

        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining(SOURCE_LANE_ID), 'warning');
        expectFollowerInvariantsUnchanged(before, 2, rendered, 2);
    });

    it('refuses context-menu curve select on a linked follower', () => {
        const follower = findLane(FOLLOWER_LANE_ID);
        const before = captureFollowerInvariants(4);
        const rendered = renderLaneRow(follower);
        const pointCircle = rendered.container.querySelector('[data-auto-point] circle');
        if (!pointCircle) {
            throw new Error('Expected follower point hit target');
        }

        fireEvent.contextMenu(pointCircle, { clientX: 80, clientY: 50 });
        fireEvent.click(rendered.getByRole('button', { name: 'Exponential' }));

        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining(SOURCE_LANE_ID), 'warning');
        expectFollowerInvariantsUnchanged(before, 4, rendered, 1);
    });

    it('refuses Delete key on Shift-selected follower-local points', () => {
        const follower = findLane(FOLLOWER_LANE_ID);
        const before = captureFollowerInvariants(4);
        const rendered = renderLaneRow(follower);
        const pointCircle = rendered.container.querySelector('[data-auto-point] circle');
        if (!pointCircle) {
            throw new Error('Expected follower point hit target');
        }

        fireEvent.mouseDown(pointCircle, { button: 0, shiftKey: true, clientX: 80, clientY: 50 });
        fireEvent.keyDown(rendered.laneGroup, { key: 'Delete' });

        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining(SOURCE_LANE_ID), 'warning');
        expectFollowerInvariantsUnchanged(before, 4, rendered, 1);
    });

    it('refuses undo and redo of a point delete after the lane becomes linked', async () => {
        const unlinked = findLane(UNLINKED_LANE_ID);
        const { container } = renderLaneRow(unlinked);
        const pointCircle = container.querySelector('[data-auto-point] circle');
        if (!pointCircle) {
            throw new Error('Expected unlinked point hit target');
        }

        fireEvent.doubleClick(pointCircle);
        expect(findLane(UNLINKED_LANE_ID).points).toEqual([]);
        expect(undoStore.value?.past).toHaveLength(1);

        // Link the lane after the delete was recorded.
        act(() => {
            automationStore.set({
                lanes: (automationStore.value?.lanes ?? []).map((lane) =>
                    lane.id === UNLINKED_LANE_ID ? { ...lane, linkedLaneId: SOURCE_LANE_ID, linkScale: 1 } : lane
                ),
            });
        });
        const pointsBeforeReplay = structuredClone(findLane(UNLINKED_LANE_ID).points);
        const sourceBeforeReplay = structuredClone(findLane(SOURCE_LANE_ID).points);
        const sampleBeforeReplay = getAutomationValueAtBeat(UNLINKED_LANE_ID, 4);
        vi.mocked(notifyUser).mockClear();

        await undo();
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining(SOURCE_LANE_ID), 'warning');
        expect(findLane(UNLINKED_LANE_ID).points).toEqual(pointsBeforeReplay);
        expect(findLane(SOURCE_LANE_ID).points).toEqual(sourceBeforeReplay);
        expect(findLane(UNLINKED_LANE_ID).linkedLaneId).toBe(SOURCE_LANE_ID);
        expect(findLane(UNLINKED_LANE_ID).linkScale).toBe(1);
        expect(getAutomationValueAtBeat(UNLINKED_LANE_ID, 4)).toBe(sampleBeforeReplay);

        const sentinelPoints = [{ id: 'sentinel', beat: 4, value: 0.12, curve: 'linear' as const, tension: 0 }];
        act(() => {
            automationStore.set({
                lanes: (automationStore.value?.lanes ?? []).map((lane) =>
                    lane.id === UNLINKED_LANE_ID ? { ...lane, points: sentinelPoints } : lane
                ),
            });
        });
        vi.mocked(notifyUser).mockClear();
        await redo();
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining(SOURCE_LANE_ID), 'warning');
        expect(findLane(UNLINKED_LANE_ID).points).toEqual(sentinelPoints);
        expect(findLane(SOURCE_LANE_ID).points).toEqual(sourceBeforeReplay);
        expect(findLane(UNLINKED_LANE_ID).linkedLaneId).toBe(SOURCE_LANE_ID);
        expect(findLane(UNLINKED_LANE_ID).linkScale).toBe(1);
        expect(getAutomationValueAtBeat(UNLINKED_LANE_ID, 4)).toBe(sampleBeforeReplay);
    });

    it('refuses undo and redo of a curve edit after the lane becomes linked', async () => {
        const rendered = renderLaneRow(findLane(UNLINKED_LANE_ID));
        const pointCircle = rendered.container.querySelector('[data-auto-point] circle');
        if (!pointCircle) {
            throw new Error('Expected unlinked point hit target');
        }
        const pointsBeforeEdit = structuredClone(findLane(UNLINKED_LANE_ID).points);

        fireEvent.contextMenu(pointCircle, { clientX: 80, clientY: 50 });
        fireEvent.click(rendered.getByRole('button', { name: 'Exponential' }));
        const pointsAfterEdit = structuredClone(findLane(UNLINKED_LANE_ID).points);
        expect(pointsAfterEdit).toEqual([{ id: 'u1', beat: 4, value: 0.5, curve: 'exponential', tension: 0.5 }]);
        expect(undoStore.value?.past).toHaveLength(1);

        // Link the lane after the curve edit was recorded.
        act(() => {
            automationStore.set({
                lanes: (automationStore.value?.lanes ?? []).map((lane) =>
                    lane.id === UNLINKED_LANE_ID ? { ...lane, linkedLaneId: SOURCE_LANE_ID, linkScale: 1 } : lane
                ),
            });
        });
        const sourceBeforeReplay = structuredClone(findLane(SOURCE_LANE_ID).points);
        vi.mocked(notifyUser).mockClear();

        await undo();
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining(SOURCE_LANE_ID), 'warning');
        expect(findLane(UNLINKED_LANE_ID).points).toEqual(pointsAfterEdit);
        // The refused step still moves through the history.
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(1);

        // With the earlier shape back in place, a redo that wrote anything would show.
        act(() => {
            automationStore.set({
                lanes: (automationStore.value?.lanes ?? []).map((lane) =>
                    lane.id === UNLINKED_LANE_ID ? { ...lane, points: pointsBeforeEdit } : lane
                ),
            });
        });
        vi.mocked(notifyUser).mockClear();

        await redo();
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining(SOURCE_LANE_ID), 'warning');
        expect(findLane(UNLINKED_LANE_ID).points).toEqual(pointsBeforeEdit);
        expect(findLane(SOURCE_LANE_ID).points).toEqual(sourceBeforeReplay);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(0);
    });

    it('refuses pushing undo when a point drag lane becomes linked mid-drag', () => {
        const unlinked = findLane(UNLINKED_LANE_ID);
        const { container } = renderLaneRow(unlinked);
        const pointCircle = container.querySelector('[data-auto-point] circle');
        if (!pointCircle) {
            throw new Error('Expected unlinked point hit target');
        }

        fireEvent.mouseDown(pointCircle, { button: 0, clientX: 80, clientY: 50 });
        fireEvent.mouseMove(window, { clientX: 120, clientY: 20 });

        act(() => {
            automationStore.set({
                lanes: (automationStore.value?.lanes ?? []).map((lane) =>
                    lane.id === UNLINKED_LANE_ID ? { ...lane, linkedLaneId: SOURCE_LANE_ID, linkScale: 1 } : lane
                ),
            });
        });
        const pointsAfterLink = structuredClone(findLane(UNLINKED_LANE_ID).points);

        fireEvent.mouseUp(window, { clientX: 120, clientY: 20 });

        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining(SOURCE_LANE_ID), 'warning');
        expect(undoStore.value?.past ?? []).toHaveLength(0);
        expect(findLane(UNLINKED_LANE_ID).linkedLaneId).toBe(SOURCE_LANE_ID);
        expect(findLane(UNLINKED_LANE_ID).linkScale).toBe(1);
        expect(findLane(UNLINKED_LANE_ID).points).toEqual(pointsAfterLink);
    });

    it('refuses undo and redo of a point drag after the lane becomes linked', async () => {
        const unlinked = findLane(UNLINKED_LANE_ID);
        const { container } = renderLaneRow(unlinked);
        const pointCircle = container.querySelector('[data-auto-point] circle');
        if (!pointCircle) {
            throw new Error('Expected unlinked point hit target');
        }

        fireEvent.mouseDown(pointCircle, { button: 0, clientX: 80, clientY: 50 });
        fireEvent.mouseMove(window, { clientX: 120, clientY: 20 });
        fireEvent.mouseUp(window, { clientX: 120, clientY: 20 });
        expect(findLane(UNLINKED_LANE_ID).points[0]?.beat).toBeCloseTo(6);
        expect(undoStore.value?.past).toHaveLength(1);

        act(() => {
            automationStore.set({
                lanes: (automationStore.value?.lanes ?? []).map((lane) =>
                    lane.id === UNLINKED_LANE_ID ? { ...lane, linkedLaneId: SOURCE_LANE_ID, linkScale: 1 } : lane
                ),
            });
        });
        const pointsBeforeReplay = structuredClone(findLane(UNLINKED_LANE_ID).points);
        const sourceBeforeReplay = structuredClone(findLane(SOURCE_LANE_ID).points);
        const sampleBeforeReplay = getAutomationValueAtBeat(UNLINKED_LANE_ID, 4);
        vi.mocked(notifyUser).mockClear();

        await undo();
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining(SOURCE_LANE_ID), 'warning');
        expect(findLane(UNLINKED_LANE_ID).points).toEqual(pointsBeforeReplay);
        expect(findLane(SOURCE_LANE_ID).points).toEqual(sourceBeforeReplay);
        expect(findLane(UNLINKED_LANE_ID).linkedLaneId).toBe(SOURCE_LANE_ID);
        expect(findLane(UNLINKED_LANE_ID).linkScale).toBe(1);
        expect(getAutomationValueAtBeat(UNLINKED_LANE_ID, 4)).toBe(sampleBeforeReplay);

        const sentinelPoints = [{ id: 'sentinel', beat: 7, value: 0.12, curve: 'linear' as const, tension: 0 }];
        act(() => {
            automationStore.set({
                lanes: (automationStore.value?.lanes ?? []).map((lane) =>
                    lane.id === UNLINKED_LANE_ID ? { ...lane, points: sentinelPoints } : lane
                ),
            });
        });
        vi.mocked(notifyUser).mockClear();
        await redo();
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining(SOURCE_LANE_ID), 'warning');
        expect(findLane(UNLINKED_LANE_ID).points).toEqual(sentinelPoints);
        expect(findLane(SOURCE_LANE_ID).points).toEqual(sourceBeforeReplay);
        expect(findLane(UNLINKED_LANE_ID).linkedLaneId).toBe(SOURCE_LANE_ID);
        expect(findLane(UNLINKED_LANE_ID).linkScale).toBe(1);
        expect(getAutomationValueAtBeat(UNLINKED_LANE_ID, 4)).toBe(sampleBeforeReplay);
    });

    it('still allows click-add, draw, drag, and double-click delete on an unlinked lane', async () => {
        // Click-to-add
        {
            const { svg, unmount } = renderLaneRow(findLane(UNLINKED_LANE_ID));
            fireEvent.mouseDown(svg, { button: 0, clientX: 40, clientY: 30 });
            fireEvent.mouseUp(window, { clientX: 40, clientY: 30 });
            expect(notifyUser).not.toHaveBeenCalled();
            await vi.waitFor(() => {
                expect(executeUserAppAction).toHaveBeenCalledTimes(1);
            });
            unmount();
        }

        // Draw mode
        {
            const raf = stubManualRaf();
            workspaceStore.set({ ...defaultWorkspaceState, activeTool: 'draw' });
            const { svg, unmount } = renderLaneRow(findLane(UNLINKED_LANE_ID));
            try {
                fireEvent.mouseDown(svg, { button: 0, clientX: 40, clientY: 30 });
                fireEvent.mouseMove(window, { clientX: 60, clientY: 20 });
                raf.flushAll();
                fireEvent.mouseUp(window, { clientX: 60, clientY: 20 });
                expect(notifyUser).not.toHaveBeenCalled();
                expect(findLane(UNLINKED_LANE_ID).points.length).toBeGreaterThan(1);
            } finally {
                unmount();
                vi.unstubAllGlobals();
                workspaceStore.set({ ...defaultWorkspaceState, activeTool: 'select' });
            }
        }

        // Drag existing point
        {
            automationStore.set({ lanes: [makeSourceLane(), makeFollowerLane(), makeUnlinkedLane()] });
            const { container, unmount } = renderLaneRow(findLane(UNLINKED_LANE_ID));
            const pointCircle = container.querySelector('[data-auto-point] circle');
            if (!pointCircle) {
                throw new Error('Expected unlinked point hit target');
            }
            fireEvent.mouseDown(pointCircle, { button: 0, clientX: 80, clientY: 50 });
            fireEvent.mouseMove(window, { clientX: 120, clientY: 20 });
            fireEvent.mouseUp(window, { clientX: 120, clientY: 20 });
            expect(notifyUser).not.toHaveBeenCalled();
            expect(findLane(UNLINKED_LANE_ID).points[0]?.beat).toBeCloseTo(6);
            unmount();
        }

        // Double-click delete
        {
            automationStore.set({ lanes: [makeSourceLane(), makeFollowerLane(), makeUnlinkedLane()] });
            const { container, unmount } = renderLaneRow(findLane(UNLINKED_LANE_ID));
            const pointCircle = container.querySelector('[data-auto-point] circle');
            if (!pointCircle) {
                throw new Error('Expected unlinked point hit target');
            }
            fireEvent.doubleClick(pointCircle);
            expect(notifyUser).not.toHaveBeenCalled();
            expect(findLane(UNLINKED_LANE_ID).points).toEqual([]);
            unmount();
        }
    });
});
