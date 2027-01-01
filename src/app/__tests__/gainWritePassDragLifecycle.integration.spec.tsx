import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { timelineViewStore, trackStore } from '#/modules/Arrangement/stores';
import { insertAutomationLanePoints } from '#/modules/Automation/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, redo, undo } from '#/modules/Command/useCases';
import { DOC_PREFIX_ROOT, subscribeToCrdtChanges } from '#/modules/CrdtDocument/useCases';
import { AutomationBottomPanel } from '#/modules/TimelineEditor/presentations/views';
import { transportStore } from '#/modules/Transport/stores';
import { stopPlayback } from '#/modules/Transport/useCases';
import { closeCommandPalette } from '#/modules/WorkspaceShell/useCases';
import { valuesEqual } from '#/utils/structuralEquality';
import { isDragGestureActive } from '#/utils/UI/activeDragGesture';

import {
    gainLane,
    rawGainLane,
    playAt,
    resetHistory,
    setCursorBeat,
    setupGainWritePassFixture,
    teardownGainWritePassFixture,
} from './gainWritePassCompFixture';
import { gainPointCapture, gestureGain, MeasuredResizeObserver } from './gainWritePassPointGestureFixture';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

type Lane = ReturnType<typeof gainLane>;
type UndoEntry = NonNullable<typeof undoHistoryStore.value>['past'][number];
type UndoStep = { kind: 'scalar' | 'recording' | 'callback'; before: Lane; after: Lane };
type Position = { x: number; y: number; step: number };

function positionOf(pointId: string): Position {
    const capture = gainPointCapture(pointId);
    const cx = capture.getAttribute('cx');
    const cy = capture.getAttribute('cy');
    const step = timelineViewStore.value?.pixelsPerBeat;
    if (cx === null || cy === null || !step) {
        throw new Error('Expected the live Gain point and timeline coordinates.');
    }
    return { x: Number(cx), y: Number(cy), step };
}

function movePoint(state: Lane, pointId: string, beat: number): Lane {
    return {
        ...state,
        points: state.points
            .map((point) => (point.id === pointId ? { ...point, beat } : point))
            .sort((left, right) => left.beat - right.beat),
    };
}

async function startFirstLap() {
    await act(async () => {
        await insertAutomationLanePoints(gainLane(), {
            kind: 'point',
            point: { beat: 9, value: 0.55, curve: 'linear', tension: 0 },
        });
    });
    const before = structuredClone(gainLane());
    expect(rawGainLane()).toEqual(before);
    resetHistory();
    transportStore.set({ ...transportStore.value!, isLooping: true, loopStart: 2, loopEnd: 8 });
    await playAt(2);
    await gestureGain([
        [2, 0.4],
        [7, 0.5],
        [2, 0.6],
    ]);
    const firstLap = structuredClone(gainLane());
    expect(rawGainLane()).toEqual(firstLap);
    expect(firstLap.writePassComp?.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(1);
    const pointId = firstLap.points.find((point) => point.beat === 9)?.id;
    if (!pointId) {
        throw new Error('Expected the existing exterior Gain identity.');
    }
    return { before, firstLap, pointId };
}

async function gainInput(beat: number, gain: number): Promise<void> {
    setCursorBeat(beat);
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === 'track');
    if (!track) {
        throw new Error('Expected the rolling Gain input owner.');
    }
    await act(async () => {
        await executeAppAction({
            type: 'setTrackGain',
            payload: { trackId: track.id, gain, expectedGain: track.gain },
        });
    });
}

function historyKind(entry: UndoEntry): UndoStep['kind'] {
    if (entry.kind === 'callback' && entry.label === 'Move automation point') {
        return 'callback';
    }
    if (entry.kind === 'action' && entry.action.type === 'setTrackGain') {
        return 'scalar';
    }
    if (entry.kind === 'action' && entry.action.type === 'restoreAutomationLanePoints') {
        return 'recording';
    }
    throw new Error(`Unexpected history entry during Gain recording: ${entry.label}`);
}

async function undoOwnedRun(pointId: string, callbackBeats: number[]): Promise<UndoStep[]> {
    const budget = undoHistoryStore.value?.past.length;
    if (budget === undefined) {
        throw new Error('Expected the completed recording history.');
    }
    const steps: UndoStep[] = [];
    for (let index = 0; index < budget; index += 1) {
        const head = undoHistoryStore.value?.past.at(-1);
        if (!head) {
            break;
        }
        const kind = historyKind(head);
        const before = structuredClone(gainLane());
        await act(async () => {
            expect((await undo()).headConsumed).toBe(true);
        });
        await vi.waitFor(() => expect(rawGainLane()).toEqual(gainLane()));
        expect(gainLane().points.some((point) => point.id === pointId)).toBe(true);
        steps.push({ kind, before, after: structuredClone(gainLane()) });
    }
    const scalarSteps = steps.filter((step) => step.kind === 'scalar');
    expect(scalarSteps.map((step) => step.after)).toEqual(scalarSteps.map((step) => step.before));
    const pointPreservingSteps = steps.filter((step) => step.kind !== 'callback');
    expect(pointPreservingSteps.map((step) => step.after.points.find((point) => point.id === pointId))).toEqual(
        pointPreservingSteps.map((step) => step.before.points.find((point) => point.id === pointId))
    );
    const callbackSteps = steps.filter((step) => step.kind === 'callback');
    expect(callbackSteps).toHaveLength(callbackBeats.length);
    const expectedCallbacks = callbackBeats.map((beat, index) => {
        const step = callbackSteps[index];
        if (!step) {
            throw new Error('Expected each committed point callback in its original order.');
        }
        return movePoint(step.before, pointId, beat);
    });
    expect(callbackSteps.map((step) => step.after)).toEqual(expectedCallbacks);
    expect(undoHistoryStore.value?.past).toHaveLength(0);
    return steps;
}

async function redoOwnedRun(steps: UndoStep[]): Promise<void> {
    for (const step of [...steps].reverse()) {
        expect(undoHistoryStore.value?.future[0]).toBeDefined();
        await act(async () => {
            await redo();
        });
        await vi.waitFor(() => expect(rawGainLane()).toEqual(gainLane()));
        expect(gainLane()).toEqual(step.before);
        expect(rawGainLane()).toEqual(step.before);
    }
}

function commitPointGesture(pointId: string): void {
    const { x, y, step } = positionOf(pointId);
    fireEvent.mouseDown(gainPointCapture(pointId), { button: 0, clientX: x, clientY: y });
    fireEvent.mouseMove(window, { clientX: x + step, clientY: y, shiftKey: true });
    fireEvent.mouseUp(window, { button: 0, clientX: x + step, clientY: y, shiftKey: true });
}

async function twoPointGestures() {
    const { before, firstLap, pointId } = await startFirstLap();
    const localCurves: Lane[] = [];
    const stopObserving = subscribeToCrdtChanges((docId, hint) => {
        if (docId === DOC_PREFIX_ROOT && hint?.localSlots.includes('automation')) {
            localCurves.push(structuredClone(rawGainLane()));
        }
    });
    try {
        const early: Array<{ raw: Lane; projected: Lane; callbacks: number; localCurves: Lane[] }> = [];
        for (let index = 0; index < 2; index += 1) {
            act(() => commitPointGesture(pointId));
            early.push({
                raw: structuredClone(rawGainLane()),
                projected: structuredClone(gainLane()),
                callbacks: undoHistoryStore.value?.past.filter((entry) => entry.kind === 'callback').length ?? 0,
                localCurves: localCurves.slice(),
            });
        }
        const first = movePoint(firstLap, pointId, 10);
        const second = movePoint(firstLap, pointId, 11);
        expect(early.map((observation) => observation.projected)).toEqual([first, second]);
        await vi.waitFor(() => expect(rawGainLane()).toEqual(second));
        await vi.waitFor(() =>
            expect(undoHistoryStore.value?.past.filter((entry) => entry.kind === 'callback')).toHaveLength(2)
        );
        console.info(
            'Gain two-gesture publication timing',
            early.map((observation) => ({
                rawPoints: observation.raw.points,
                projectedPoints: observation.projected.points,
                callbacks: observation.callbacks,
                localPublications: observation.localCurves.length,
            }))
        );
        return { before, firstLap, pointId, first, second, early };
    } finally {
        stopObserving();
    }
}

const endings = [
    {
        name: 'Escape',
        beat: 9,
        callbackBeats: [],
        finish: (_position: Position) => fireEvent.keyDown(window, { key: 'Escape' }),
    },
    {
        name: 'MouseUp',
        beat: 10,
        callbackBeats: [9],
        finish: ({ x, y, step }: Position) =>
            fireEvent.mouseUp(window, { button: 0, clientX: x + step, clientY: y, shiftKey: true }),
    },
];

describe('Gain point drag recording lifecycle', () => {
    beforeEach(() => {
        setupGainWritePassFixture();
        vi.stubGlobal('ResizeObserver', MeasuredResizeObserver);
        closeCommandPalette();
        render(
            <TooltipProvider>
                <AutomationBottomPanel />
            </TooltipProvider>
        );
    });
    afterEach(teardownGainWritePassFixture);

    it.each(endings)('keeps a real Write wrap undoable when the held Gain drag ends with $name', async (ending) => {
        const { before, firstLap, pointId } = await startFirstLap();
        await gainInput(7, 0.7);
        expect(rawGainLane()).toEqual(firstLap);
        const position = positionOf(pointId);
        await act(async () => {
            fireEvent.mouseDown(gainPointCapture(pointId), {
                button: 0,
                clientX: position.x,
                clientY: position.y,
            });
            fireEvent.mouseMove(window, {
                clientX: position.x + position.step,
                clientY: position.y,
                shiftKey: true,
            });
        });
        const preview = movePoint(firstLap, pointId, 10);
        expect(gainLane()).toEqual(preview);
        await vi.waitFor(() => expect(rawGainLane()).toEqual(preview));
        expect(isDragGestureActive()).toBe(true);
        await gainInput(2, 0.8);
        expect(isDragGestureActive()).toBe(true);
        const afterWrap = structuredClone(gainLane());
        expect(rawGainLane()).toEqual(afterWrap);
        const recorded = afterWrap.writePassComp?.passes.filter((pass) => pass.kind === 'recorded');
        expect(recorded).toHaveLength(2);
        expect(recorded?.at(-1)).toMatchObject({ startBeat: 2, endBeat: 7 });
        expect(afterWrap.points).not.toEqual(preview.points);
        expect(afterWrap.points.find((point) => point.id === pointId)).toEqual(
            preview.points.find((point) => point.id === pointId)
        );
        await act(async () => {
            ending.finish(position);
        });
        expect(isDragGestureActive()).toBe(false);
        const released = movePoint(afterWrap, pointId, ending.beat);
        expect(gainLane()).toEqual(released);
        await vi.waitFor(() => expect(rawGainLane()).toEqual(released));
        expect(gainLane().writePassComp).toEqual(afterWrap.writePassComp);
        await vi.waitFor(() =>
            expect(undoHistoryStore.value?.past.filter((entry) => entry.kind === 'callback')).toHaveLength(
                ending.callbackBeats.length
            )
        );
        expect(transportStore.value?.isPlaying).toBe(true);
        setCursorBeat(8);
        await act(async () => {
            await stopPlayback();
        });
        await vi.waitFor(() => expect(rawGainLane()).toEqual(gainLane()));
        expect(transportStore.value?.isPlaying).toBe(false);
        const after = structuredClone(gainLane());
        expect(after.writePassComp?.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(3);
        const steps = await undoOwnedRun(pointId, ending.callbackBeats);
        expect(gainLane()).toEqual(before);
        expect(rawGainLane()).toEqual(before);
        await redoOwnedRun(steps);
        expect(gainLane()).toEqual(after);
        expect(rawGainLane()).toEqual(after);
    });

    it('keeps both same-turn committed Gain point gestures reachable through ordered Undo and Redo', async () => {
        const { before, firstLap, pointId, first, second } = await twoPointGestures();
        expect(first.writePassComp).toEqual(firstLap.writePassComp);
        expect(second.writePassComp).toEqual(firstLap.writePassComp);
        await gestureGain([[7, 0.9]]);
        setCursorBeat(8);
        await act(async () => {
            await stopPlayback();
        });
        await vi.waitFor(() => expect(rawGainLane()).toEqual(gainLane()));
        const after = structuredClone(gainLane());
        const steps = await undoOwnedRun(pointId, [10, 9]);
        expect(steps.filter((step) => step.kind === 'callback').map((step) => step.after)).toEqual([first, firstLap]);
        expect(gainLane()).toEqual(before);
        expect(rawGainLane()).toEqual(before);
        await redoOwnedRun(steps);
        expect(gainLane()).toEqual(after);
        expect(rawGainLane()).toEqual(after);
    });

    it('keeps committed Gain point callbacks behind their owned document publication', async () => {
        const { first, second, early } = await twoPointGestures();
        const premature = early.map((observation) => {
            let published = 0;
            if (observation.localCurves.some((raw) => valuesEqual(raw, first))) {
                published = 1;
            }
            if (observation.localCurves.some((raw) => valuesEqual(raw, second))) {
                published = 2;
            }
            return observation.callbacks > published;
        });
        expect(premature).toEqual([false, false]);
    });
});
