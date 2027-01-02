import { type ReactElement, type MouseEvent as ReactMouseEvent } from 'react';

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { type AutomationLane, type AutomationPoint } from '../../../models/AutomationViewTypes';
import { onDrawMouseDown, onRubberBandStart, onTensionMouseDown, onPointMouseDown } from '../automationDrag';

const mocks = vi.hoisted(() => ({
    automationState: {
        lanes: [] as Array<{
            id: string;
            points: Array<{ id?: string; beat: number; value: number; curve: string; tension: number }>;
        }>,
    },
    removeAutomationPoint: vi.fn(),
    updateAutomationPoint: vi.fn(),
    setAutomationPointTension: vi.fn(),
    beginDrawSession: vi.fn(),
    paintDrawPoint: vi.fn(),
    endDrawSession: vi.fn(),
    cancelDrawSession: vi.fn(),
    selectPointsInRange: vi.fn(),
    pushUndoEntry: vi.fn(),
    executeUserAppAction: vi.fn(),
}));

vi.mock('#/modules/Automation/stores', () => ({
    automationStore: {
        get value() {
            return mocks.automationState;
        },
    },
}));

vi.mock('#/modules/Automation/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/useCases')>()),
    removeAutomationPoint: mocks.removeAutomationPoint,
    updateAutomationPoint: mocks.updateAutomationPoint,
    setAutomationPointTension: mocks.setAutomationPointTension,
    beginDrawSession: mocks.beginDrawSession,
    paintDrawPoint: mocks.paintDrawPoint,
    endDrawSession: mocks.endDrawSession,
    cancelDrawSession: mocks.cancelDrawSession,
    selectPointsInRange: mocks.selectPointsInRange,
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppAction: vi.fn(),
    executeUserAppAction: mocks.executeUserAppAction,
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    getExecutableAppActionEffect: vi.fn(() => null),
    resetActionReplayAuthority: vi.fn(),
    pushUndoEntry: mocks.pushUndoEntry,
}));

// ── Fixtures ─────────────────────────────────────────────────────────────
// Coordinate mapping: 10px per beat, y 0..100 → value 1..0.
const coords = {
    getRect: (): DOMRect => new DOMRect(0, 0, 200, 100),
    xToBeat: (x: number): number => x / 10,
    yToValue: (y: number): number => 1 - y / 100,
};

const makePoint = (beat: number, value: number, overrides: Partial<AutomationPoint> = {}): AutomationPoint => ({
    beat,
    value,
    curve: 'linear',
    tension: 0,
    ...overrides,
});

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

const setRubberBand = vi.fn();
const setSelectedPoints = vi.fn();
const setTensionDrag = vi.fn();
const setDragPointBeat = vi.fn();

type SurfaceProps = {
    onSurfaceMouseDown: (event: ReactMouseEvent<HTMLDivElement>) => void;
    withPointChild?: boolean;
};

const Surface = ({ onSurfaceMouseDown, withPointChild = false }: SurfaceProps): ReactElement => (
    <div aria-label="lane-surface" onMouseDown={onSurfaceMouseDown}>
        {withPointChild ? <button type="button" aria-label="existing-point" data-auto-point="true" /> : null}
    </div>
);

const renderSurface = (props: SurfaceProps): HTMLElement => {
    render(<Surface {...props} />);
    return screen.getByLabelText('lane-surface');
};

describe('automationDrag', () => {
    afterEach(() => {
        // Assertions can fail before mouseup; retire any live global drag through its public cancel path.
        fireEvent.keyDown(window, { key: 'Escape' });
    });

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.automationState = { lanes: [] };
        mocks.selectPointsInRange.mockReturnValue([]);
        mocks.beginDrawSession.mockReturnValue(true);
        mocks.updateAutomationPoint.mockReset();
        mocks.updateAutomationPoint.mockReturnValue(true);
        mocks.setAutomationPointTension.mockReturnValue(true);
    });

    describe('onDrawMouseDown', () => {
        it('begins a draw session, paints through the drag, and ends on mouse-up', () => {
            const lane = makeLane([]);
            const surface = renderSurface({
                onSurfaceMouseDown: (event) => onDrawMouseDown(event, lane, 0.25, coords),
            });

            fireEvent.mouseDown(surface, { clientX: 50, clientY: 40 });
            expect(mocks.beginDrawSession).toHaveBeenCalledWith('lane-1', 0.25, false);
            expect(mocks.paintDrawPoint).toHaveBeenCalledWith(5, 0.6);

            fireEvent.mouseMove(window, { clientX: 80, clientY: 20 });
            expect(mocks.paintDrawPoint).toHaveBeenLastCalledWith(8, 0.8);

            fireEvent.mouseUp(window, { clientX: 80, clientY: 20 });
            expect(mocks.endDrawSession).toHaveBeenCalledTimes(1);

            // Listeners are torn down: further movement paints nothing
            fireEvent.mouseMove(window, { clientX: 100, clientY: 10 });
            expect(mocks.paintDrawPoint).toHaveBeenCalledTimes(2);
        });

        it('passes shift state into the draw session and clamps beats at zero', () => {
            const lane = makeLane([]);
            const surface = renderSurface({
                onSurfaceMouseDown: (event) => onDrawMouseDown(event, lane, 1, coords),
            });

            fireEvent.mouseDown(surface, { clientX: -30, clientY: 40, shiftKey: true });

            expect(mocks.beginDrawSession).toHaveBeenCalledWith('lane-1', 1, true);
            expect(mocks.paintDrawPoint).toHaveBeenCalledWith(0, 0.6);

            // Tear down this gesture's window listeners — otherwise they outlive
            // the test and double-fire alongside a later test's own listeners.
            fireEvent.mouseUp(window, { clientX: -30, clientY: 40 });
        });

        it('Escape cancels the session instead of ending it, and stops forwarding further paints', () => {
            const lane = makeLane([]);
            const surface = renderSurface({
                onSurfaceMouseDown: (event) => onDrawMouseDown(event, lane, 0.25, coords),
            });

            fireEvent.mouseDown(surface, { clientX: 50, clientY: 40 });
            fireEvent.mouseMove(window, { clientX: 80, clientY: 20 });

            fireEvent.keyDown(window, { key: 'Escape' });

            expect(mocks.cancelDrawSession).toHaveBeenCalledTimes(1);
            expect(mocks.endDrawSession).not.toHaveBeenCalled();

            // Listeners are torn down: further movement paints nothing, and a real
            // mouseup after Escape does not also end the (already-cancelled) session.
            fireEvent.mouseMove(window, { clientX: 100, clientY: 10 });
            fireEvent.mouseUp(window, { clientX: 100, clientY: 10 });
            expect(mocks.paintDrawPoint).toHaveBeenCalledTimes(2);
            expect(mocks.endDrawSession).not.toHaveBeenCalled();
            expect(mocks.cancelDrawSession).toHaveBeenCalledTimes(1);
        });

        it('returns a noop cancel without painting or attaching listeners when beginDrawSession returns false', () => {
            mocks.beginDrawSession.mockReturnValue(false);
            const lane = makeLane([]);
            const surface = renderSurface({
                onSurfaceMouseDown: (event) => onDrawMouseDown(event, lane, 0.25, coords),
            });

            fireEvent.mouseDown(surface, { clientX: 50, clientY: 40 });
            expect(mocks.beginDrawSession).toHaveBeenCalledWith('lane-1', 0.25, false);
            expect(mocks.paintDrawPoint).not.toHaveBeenCalled();

            fireEvent.mouseMove(window, { clientX: 80, clientY: 20 });
            fireEvent.mouseUp(window, { clientX: 80, clientY: 20 });
            expect(mocks.paintDrawPoint).not.toHaveBeenCalled();
            expect(mocks.endDrawSession).not.toHaveBeenCalled();
            expect(mocks.cancelDrawSession).not.toHaveBeenCalled();
        });
    });

    describe('onRubberBandStart', () => {
        it('dispatches a point insertion on a click without a drag', () => {
            const lane = makeLane([]);
            const surface = renderSurface({
                onSurfaceMouseDown: (event) => onRubberBandStart(event, lane, setRubberBand, setSelectedPoints, coords),
            });

            fireEvent.mouseDown(surface, { clientX: 50, clientY: 40 });
            const clear = setSelectedPoints.mock.lastCall?.[0];
            expect(clear([3])).toEqual([]);
            expect(setRubberBand).toHaveBeenCalledWith({ x1: 50, y1: 40, x2: 50, y2: 40 });

            fireEvent.mouseUp(window, { clientX: 50, clientY: 40 });

            expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
                {
                    type: 'insertAutomationLanePoints',
                    payload: {
                        laneId: 'lane-1',
                        owner: { trackId: 'track-1', parameterId: 'volume' },
                        insertion: { kind: 'point', point: { beat: 5, value: 0.6, curve: 'linear', tension: 0 } },
                    },
                },
                expect.objectContaining({ authorizeFirstHandler: expect.any(Function) })
            );
        });

        it('a meaningful drag selects the points in range instead of adding one', () => {
            mocks.selectPointsInRange.mockReturnValue([1, 2]);
            const lane = makeLane([]);
            const surface = renderSurface({
                onSurfaceMouseDown: (event) => onRubberBandStart(event, lane, setRubberBand, setSelectedPoints, coords),
            });

            fireEvent.mouseDown(surface, { clientX: 50, clientY: 40 });
            fireEvent.mouseMove(window, { clientX: 150, clientY: 80 });

            const updater = setRubberBand.mock.lastCall?.[0];
            expect(updater({ x1: 50, y1: 40, x2: 50, y2: 40 })).toEqual({ x1: 50, y1: 40, x2: 150, y2: 80 });

            fireEvent.mouseUp(window, { clientX: 150, clientY: 80 });

            // beats 5..15, values low→high from the y extremes
            expect(mocks.selectPointsInRange).toHaveBeenCalledWith('lane-1', 5, 15, expect.closeTo(0.2), 0.6);
            const select = setSelectedPoints.mock.lastCall?.[0];
            expect(select([3])).toEqual([1, 2]);
            expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
            expect(setRubberBand).toHaveBeenLastCalledWith(null);
        });

        it('shift-drag toggles the found points against the previous selection', () => {
            mocks.selectPointsInRange.mockReturnValue([1, 2]);
            const lane = makeLane([]);
            const surface = renderSurface({
                onSurfaceMouseDown: (event) => onRubberBandStart(event, lane, setRubberBand, setSelectedPoints, coords),
            });

            fireEvent.mouseDown(surface, { clientX: 50, clientY: 40, shiftKey: true });
            // Shift keeps the previous selection alive on mouse-down
            expect(setSelectedPoints).not.toHaveBeenCalled();

            fireEvent.mouseMove(window, { clientX: 150, clientY: 80 });
            fireEvent.mouseUp(window, { clientX: 150, clientY: 80 });

            const updater = setSelectedPoints.mock.lastCall?.[0];
            expect(typeof updater).toBe('function');
            expect(updater([1])).toEqual([2]);
            expect(updater([3])).toEqual(expect.arrayContaining([1, 2, 3]));
        });

        it('does nothing when the press starts on an existing point element', () => {
            const lane = makeLane([]);
            renderSurface({
                onSurfaceMouseDown: (event) => onRubberBandStart(event, lane, setRubberBand, setSelectedPoints, coords),
                withPointChild: true,
            });

            fireEvent.mouseDown(screen.getByLabelText('existing-point'), { clientX: 10, clientY: 10 });

            expect(setRubberBand).not.toHaveBeenCalled();
            expect(setSelectedPoints).not.toHaveBeenCalled();
        });

        it('Escape clears the rubber band and neither adds a point nor selects a range', () => {
            const lane = makeLane([]);
            const surface = renderSurface({
                onSurfaceMouseDown: (event) => onRubberBandStart(event, lane, setRubberBand, setSelectedPoints, coords),
            });

            fireEvent.mouseDown(surface, { clientX: 50, clientY: 40 });
            fireEvent.mouseMove(window, { clientX: 150, clientY: 80 });
            setRubberBand.mockClear();

            fireEvent.keyDown(window, { key: 'Escape' });

            expect(setRubberBand).toHaveBeenCalledWith(null);
            expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
            expect(mocks.selectPointsInRange).not.toHaveBeenCalled();

            // Listeners are torn down: a mouseup after Escape does nothing further.
            fireEvent.mouseUp(window, { clientX: 150, clientY: 80 });
            expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        });
    });

    describe('onTensionMouseDown', () => {
        it('dragging vertically retunes the tension, clamped to [-1, 1]', () => {
            const lane = makeLane([makePoint(2, 0.5, { curve: 's-curve', tension: 0.2 })]);
            const surface = renderSurface({
                onSurfaceMouseDown: (event) =>
                    onTensionMouseDown(
                        makePoint(2, 0.5, { curve: 's-curve', tension: 0.2 }),
                        event,
                        lane,
                        setTensionDrag
                    ),
            });

            fireEvent.mouseDown(surface, { clientX: 20, clientY: 100 });
            expect(setTensionDrag).toHaveBeenCalledWith({ beat: 2, initialTension: 0.2 });

            fireEvent.mouseMove(window, { clientX: 20, clientY: 130 });
            expect(mocks.setAutomationPointTension).toHaveBeenLastCalledWith(
                'lane-1',
                makePoint(2, 0.5, { curve: 's-curve', tension: 0.2 }),
                { expectedTension: 0.2, tension: 0.5 }
            );

            fireEvent.mouseMove(window, { clientX: 20, clientY: 400 });
            expect(mocks.setAutomationPointTension).toHaveBeenLastCalledWith(
                'lane-1',
                makePoint(2, 0.5, { curve: 's-curve', tension: 0.2 }),
                { expectedTension: 0.5, tension: 1 }
            );

            fireEvent.mouseUp(window, { clientX: 20, clientY: 400 });
            expect(setTensionDrag).toHaveBeenLastCalledWith(null);
        });

        it('does not start when the owner refuses the captured point', () => {
            mocks.setAutomationPointTension.mockReturnValue(false);
            const lane = makeLane([makePoint(2, 0.5)]);
            const surface = renderSurface({
                onSurfaceMouseDown: (event) => onTensionMouseDown(makePoint(99, 0.5), event, lane, setTensionDrag),
            });

            fireEvent.mouseDown(surface, { clientX: 20, clientY: 100 });

            expect(setTensionDrag).not.toHaveBeenCalled();
            expect(mocks.setAutomationPointTension).toHaveBeenCalledOnce();
        });

        it('Escape clears the drag state and tears the gesture down', () => {
            const lane = makeLane([makePoint(2, 0.5, { curve: 's-curve', tension: 0.2 })]);
            const surface = renderSurface({
                onSurfaceMouseDown: (event) =>
                    onTensionMouseDown(
                        makePoint(2, 0.5, { curve: 's-curve', tension: 0.2 }),
                        event,
                        lane,
                        setTensionDrag
                    ),
            });

            fireEvent.mouseDown(surface, { clientX: 20, clientY: 100 });
            fireEvent.mouseMove(window, { clientX: 20, clientY: 400 });
            expect(mocks.setAutomationPointTension).toHaveBeenLastCalledWith(
                'lane-1',
                makePoint(2, 0.5, { curve: 's-curve', tension: 0.2 }),
                { expectedTension: 0.2, tension: 1 }
            );

            fireEvent.keyDown(window, { key: 'Escape' });

            expect(setTensionDrag).toHaveBeenLastCalledWith(null);

            // Listeners are torn down: a mouseup after Escape does nothing further.
            const callsAfterCancel = mocks.setAutomationPointTension.mock.calls.length;
            fireEvent.mouseUp(window, { clientX: 20, clientY: 400 });
            expect(mocks.setAutomationPointTension).toHaveBeenCalledTimes(callsAfterCancel);
        });
    });

    describe('onPointMouseDown', () => {
        it('shift-click toggles the point in the selection without starting a drag', () => {
            const lane = makeLane([makePoint(2, 0.5)]);
            const surface = renderSurface({
                onSurfaceMouseDown: (event) =>
                    onPointMouseDown(2, event, lane, setDragPointBeat, setSelectedPoints, coords, undefined, []),
            });

            fireEvent.mouseDown(surface, { clientX: 20, clientY: 50, shiftKey: true });

            const updater = setSelectedPoints.mock.calls[0]?.[0];
            expect(updater([2, 7])).toEqual([7]);
            expect(updater([7])).toEqual([7, 2]);
            expect(setDragPointBeat).not.toHaveBeenCalled();
        });

        it('dragging moves the point continuously and records one undo entry at release', () => {
            const lane = makeLane([makePoint(2, 0.5)]);
            mocks.automationState = {
                lanes: [{ id: 'lane-1', points: [{ beat: 4, value: 0.7, curve: 'linear', tension: 0 }] }],
            };
            const surface = renderSurface({
                onSurfaceMouseDown: (event) =>
                    onPointMouseDown(2, event, lane, setDragPointBeat, setSelectedPoints, coords, undefined, []),
            });

            fireEvent.mouseDown(surface, { clientX: 20, clientY: 50 });
            expect(setDragPointBeat).toHaveBeenCalledWith(2);

            fireEvent.mouseMove(window, { clientX: 40, clientY: 30 });
            expect(mocks.updateAutomationPoint).toHaveBeenCalledWith('lane-1', 2, 0.7, 4, undefined);
            expect(setDragPointBeat).toHaveBeenLastCalledWith(4);

            // The next move addresses the point at its new beat
            fireEvent.mouseMove(window, { clientX: 50, clientY: 30 });
            expect(mocks.updateAutomationPoint).toHaveBeenLastCalledWith('lane-1', 4, 0.7, 5, undefined);

            mocks.automationState = {
                lanes: [{ id: 'lane-1', points: [{ beat: 5, value: 0.7, curve: 'linear', tension: 0 }] }],
            };
            fireEvent.mouseUp(window, { clientX: 50, clientY: 30 });

            expect(setDragPointBeat).toHaveBeenLastCalledWith(null);
            expect(mocks.pushUndoEntry).toHaveBeenCalledWith(
                'Move automation point',
                expect.any(Function),
                expect.any(Function)
            );
        });

        it('shift while dragging locks to the dominant axis', () => {
            const lane = makeLane([makePoint(2, 0.5)]);
            const surface = renderSurface({
                onSurfaceMouseDown: (event) =>
                    onPointMouseDown(2, event, lane, setDragPointBeat, setSelectedPoints, coords, undefined, []),
            });

            fireEvent.mouseDown(surface, { clientX: 20, clientY: 50 });
            // dx (4 beats) dominates dy (0.05) → value stays at the original 0.5
            fireEvent.mouseMove(window, { clientX: 60, clientY: 45, shiftKey: true });

            expect(mocks.updateAutomationPoint).toHaveBeenLastCalledWith('lane-1', 2, 0.5, 6, undefined);

            // Tear down this gesture's window listeners — otherwise they outlive
            // the test and double-fire alongside a later test's own listeners.
            fireEvent.mouseUp(window, { clientX: 60, clientY: 45, shiftKey: true });
        });

        it('matches the dragged point by exact final beat, not a nearby point within the old tolerance', () => {
            const lane = makeLane([makePoint(2, 0.5)]);
            // Array order matters: `.find` returns the first match. This
            // unrelated, stationary point merely happens to land within the old
            // `< 0.05` tolerance of where the drag ends, and it sorts before the
            // point that actually moved.
            mocks.automationState = {
                lanes: [
                    {
                        id: 'lane-1',
                        points: [
                            { beat: 4.98, value: 0.9, curve: 'linear', tension: 0 }, // unrelated, stationary
                            { beat: 5, value: 0.7, curve: 'linear', tension: 0 }, // the point actually dragged here
                        ],
                    },
                ],
            };
            const surface = renderSurface({
                onSurfaceMouseDown: (event) =>
                    onPointMouseDown(2, event, lane, setDragPointBeat, setSelectedPoints, coords, undefined, []),
            });

            fireEvent.mouseDown(surface, { clientX: 20, clientY: 50 });
            fireEvent.mouseMove(window, { clientX: 50, clientY: 30 }); // → beat 5, value 0.7
            fireEvent.mouseUp(window, { clientX: 50, clientY: 30 });

            expect(mocks.pushUndoEntry).toHaveBeenCalledWith(
                'Move automation point',
                expect.any(Function),
                expect.any(Function)
            );

            // The undo must restore from the point that actually moved (beat 5,
            // value 0.7) — a tolerance match would instead read the unrelated
            // stationary point's (beat 4.98, value 0.9).
            const undoFn = mocks.pushUndoEntry.mock.calls[0]?.[1];
            undoFn();
            expect(mocks.updateAutomationPoint).toHaveBeenLastCalledWith('lane-1', 5, 0.5, 2, undefined);
        });

        it('pins the rendered ID through crossing, same-beat final read, Undo and Redo', () => {
            const target = makePoint(2, 0.5, { id: 'target' });
            const neighbor = makePoint(2, 0.9, { id: 'neighbor' });
            const lane = makeLane([neighbor, target]);
            const surface = renderSurface({
                onSurfaceMouseDown: (event) =>
                    onPointMouseDown(2, event, lane, setDragPointBeat, setSelectedPoints, coords, 'target', []),
            });
            fireEvent.mouseDown(surface, { clientX: 20, clientY: 50 });
            fireEvent.mouseMove(window, { clientX: 50, clientY: 30 });
            expect(mocks.updateAutomationPoint).toHaveBeenLastCalledWith('lane-1', 2, 0.7, 5, 'target');
            mocks.automationState = {
                lanes: [
                    {
                        id: lane.id,
                        points: [
                            { ...neighbor, beat: 5 },
                            { ...target, beat: 5, value: 0.7 },
                        ],
                    },
                ],
            };
            fireEvent.mouseUp(window);
            expect(mocks.pushUndoEntry).toHaveBeenCalledOnce();
            const entry = mocks.pushUndoEntry.mock.calls[0];
            if (!entry) {
                throw new Error('Movement did not produce a history entry');
            }
            const [, undo, redo] = entry;
            undo();
            expect(mocks.updateAutomationPoint).toHaveBeenLastCalledWith('lane-1', 5, 0.5, 2, 'target');
            redo();
            expect(mocks.updateAutomationPoint).toHaveBeenLastCalledWith('lane-1', 2, 0.7, 5, 'target');
        });

        it('pins Escape to the captured ID even after another point occupies its beat', () => {
            const lane = makeLane([makePoint(2, 0.5, { id: 'target' })]);
            const surface = renderSurface({
                onSurfaceMouseDown: (event) =>
                    onPointMouseDown(2, event, lane, setDragPointBeat, setSelectedPoints, coords, 'target', []),
            });
            fireEvent.mouseDown(surface, { clientX: 20, clientY: 50 });
            fireEvent.mouseMove(window, { clientX: 40, clientY: 30 });
            mocks.automationState = {
                lanes: [
                    {
                        id: lane.id,
                        points: [makePoint(4, 0.9, { id: 'neighbor' }), makePoint(4, 0.7, { id: 'target' })],
                    },
                ],
            };
            fireEvent.keyDown(window, { key: 'Escape' });
            expect(mocks.updateAutomationPoint).toHaveBeenLastCalledWith('lane-1', 4, 0.5, 2, 'target');
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
            fireEvent.mouseUp(window);
        });

        it.each(['missing', 'duplicate', 'ambiguous legacy'])('refuses a %s target before drag admission', (kind) => {
            const neighbor = makePoint(2.02, 0.8, { id: 'other' });
            const points = [makePoint(2, 0.5, { id: 'target' }), neighbor];
            let id: string | undefined;
            if (kind === 'missing') {
                id = 'absent';
            }
            if (kind === 'duplicate') {
                id = 'target';
                neighbor.id = 'target';
            }
            const lane = makeLane(points);
            const surface = renderSurface({
                onSurfaceMouseDown: (event) =>
                    onPointMouseDown(2, event, lane, setDragPointBeat, setSelectedPoints, coords, id, []),
            });
            fireEvent.mouseDown(surface, { clientX: 20, clientY: 50 });
            fireEvent.mouseMove(window, { clientX: 50, clientY: 30 });
            fireEvent.mouseUp(window);
            expect(setDragPointBeat).not.toHaveBeenCalled();
            expect(mocks.updateAutomationPoint).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });

        it('does not capture another point for history when the identified target disappears', () => {
            const lane = makeLane([makePoint(2, 0.5, { id: 'target' })]);
            const surface = renderSurface({
                onSurfaceMouseDown: (event) =>
                    onPointMouseDown(2, event, lane, setDragPointBeat, setSelectedPoints, coords, 'target', []),
            });
            fireEvent.mouseDown(surface, { clientX: 20, clientY: 50 });
            fireEvent.mouseMove(window, { clientX: 50, clientY: 30 });
            mocks.automationState = { lanes: [{ id: lane.id, points: [makePoint(5, 0.9, { id: 'replacement' })] }] };
            fireEvent.mouseUp(window);
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });

        it('keeps the original pose after refusal and can later move past the ambiguous window', () => {
            const target = makePoint(2, 0.3);
            const neighbor = makePoint(4.02, 0.8);
            const lane = makeLane([target, neighbor]);
            mocks.updateAutomationPoint.mockReturnValueOnce(false).mockReturnValueOnce(true);
            const surface = renderSurface({
                onSurfaceMouseDown: (event) =>
                    onPointMouseDown(2, event, lane, setDragPointBeat, setSelectedPoints, coords, undefined, []),
            });
            fireEvent.mouseDown(surface, { clientX: 20, clientY: 70 });
            fireEvent.mouseMove(window, { clientX: 40, clientY: 40 });
            expect(mocks.updateAutomationPoint).toHaveBeenLastCalledWith('lane-1', 2, 0.6, 4, undefined);
            expect(setDragPointBeat.mock.calls).toEqual([[2]]);
            fireEvent.mouseMove(window, { clientX: 50, clientY: 30 });
            expect(mocks.updateAutomationPoint).toHaveBeenLastCalledWith('lane-1', 2, 0.7, 5, undefined);
            expect(setDragPointBeat.mock.calls).toEqual([[2], [5]]);
            mocks.automationState = {
                lanes: [{ id: lane.id, points: [neighbor, { ...target, beat: 5, value: 0.7 }] }],
            };
            fireEvent.mouseUp(window);
            expect(mocks.pushUndoEntry).toHaveBeenCalledOnce();
            const entry = mocks.pushUndoEntry.mock.calls[0];
            if (!entry) {
                throw new Error('Accepted movement requires an entry');
            }
            entry[1]();
            expect(mocks.updateAutomationPoint).toHaveBeenLastCalledWith('lane-1', 5, 0.3, 2, undefined);
            entry[2]();
            expect(mocks.updateAutomationPoint).toHaveBeenLastCalledWith('lane-1', 2, 0.7, 5, undefined);
        });

        it.each(['Escape', 'release'])('uses the last accepted pose on %s after a later refusal', (terminal) => {
            const target = makePoint(2, 0.3);
            const neighbor = makePoint(4.02, 0.8);
            const lane = makeLane([target, neighbor]);
            mocks.updateAutomationPoint.mockReturnValueOnce(true).mockReturnValueOnce(false);
            const surface = renderSurface({
                onSurfaceMouseDown: (event) =>
                    onPointMouseDown(2, event, lane, setDragPointBeat, setSelectedPoints, coords, undefined, []),
            });
            fireEvent.mouseDown(surface, { clientX: 20, clientY: 70 });
            fireEvent.mouseMove(window, { clientX: 35, clientY: 40 });
            fireEvent.mouseMove(window, { clientX: 40, clientY: 30 });
            expect(mocks.updateAutomationPoint).toHaveBeenLastCalledWith('lane-1', 3.5, 0.7, 4, undefined);
            expect(setDragPointBeat.mock.calls).toEqual([[2], [3.5]]);
            mocks.automationState = {
                lanes: [{ id: lane.id, points: [{ ...target, beat: 3.5, value: 0.6 }, neighbor] }],
            };
            if (terminal === 'Escape') {
                fireEvent.keyDown(window, { key: 'Escape' });
                expect(mocks.updateAutomationPoint).toHaveBeenLastCalledWith('lane-1', 3.5, 0.3, 2, undefined);
                expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
                fireEvent.mouseUp(window);
                return;
            }
            fireEvent.mouseUp(window);
            expect(mocks.pushUndoEntry).toHaveBeenCalledOnce();
            const entry = mocks.pushUndoEntry.mock.calls[0];
            if (!entry) {
                throw new Error('Accepted movement requires an entry');
            }
            entry[1]();
            expect(mocks.updateAutomationPoint).toHaveBeenLastCalledWith('lane-1', 3.5, 0.3, 2, undefined);
            entry[2]();
            expect(mocks.updateAutomationPoint).toHaveBeenLastCalledWith('lane-1', 2, 0.6, 3.5, undefined);
        });

        it('releasing without movement records no undo entry', () => {
            const lane = makeLane([makePoint(2, 0.5)]);
            mocks.automationState = {
                lanes: [{ id: 'lane-1', points: [{ beat: 2, value: 0.5, curve: 'linear', tension: 0 }] }],
            };
            const surface = renderSurface({
                onSurfaceMouseDown: (event) =>
                    onPointMouseDown(2, event, lane, setDragPointBeat, setSelectedPoints, coords, undefined, []),
            });

            fireEvent.mouseDown(surface, { clientX: 20, clientY: 50 });
            fireEvent.mouseUp(window, { clientX: 20, clientY: 50 });

            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });

        it('Escape restores the point to its pre-drag beat/value, clears drag state, and leaves undo untouched', () => {
            const lane = makeLane([makePoint(2, 0.5)]);
            mocks.automationState = {
                lanes: [{ id: 'lane-1', points: [{ beat: 2, value: 0.5, curve: 'linear', tension: 0 }] }],
            };
            const surface = renderSurface({
                onSurfaceMouseDown: (event) =>
                    onPointMouseDown(2, event, lane, setDragPointBeat, setSelectedPoints, coords, undefined, []),
            });

            fireEvent.mouseDown(surface, { clientX: 20, clientY: 50 });
            fireEvent.mouseMove(window, { clientX: 40, clientY: 30 }); // live-writes the point to beat 4, value 0.7
            expect(mocks.updateAutomationPoint).toHaveBeenLastCalledWith('lane-1', 2, 0.7, 4, undefined);

            fireEvent.keyDown(window, { key: 'Escape' });

            // Cancel must address the point at its current (moved-to) beat, and
            // write the original beat/value back — the same shape a commit uses.
            expect(mocks.updateAutomationPoint).toHaveBeenLastCalledWith('lane-1', 4, 0.5, 2, undefined);
            expect(setDragPointBeat).toHaveBeenLastCalledWith(null);
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();

            // Listeners are torn down: a mouseup after Escape does nothing further.
            const callsAfterCancel = mocks.updateAutomationPoint.mock.calls.length;
            fireEvent.mouseUp(window, { clientX: 40, clientY: 30 });
            expect(mocks.updateAutomationPoint).toHaveBeenCalledTimes(callsAfterCancel);
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        });
    });
});
