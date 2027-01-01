import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { automationStore } from '#/modules/Automation/stores';
import {
    addAutomationPoint,
    removeAutomationPoint,
    deleteSelectedPoints,
    adjustYZoom,
    zoomToUsedRange,
    toggleAutomationVisibility,
    removeAutomationLane,
    restoreAutomationLanes,
} from '#/modules/Automation/useCases';
import { executeUserAppAction, pushUndoEntry } from '#/modules/Command/useCases';
import { playheadPositionRef } from '#/modules/Transport/stores';
import { FADER_MAX_GAIN } from '#/utils/audioLevelLaw';
import { evaluateAutomationCurve } from '#/utils/automationCurve';
import { isDragGestureActive } from '#/utils/UI/activeDragGesture';

import { type AutomationLane, type AutomationPoint } from '../../../../models/AutomationViewTypes';
import {
    insertAutomationPointPreservingShape,
    onDrawMouseDown,
    onPointMouseDown,
    onRubberBandStart,
    onTensionMouseDown,
    applyCurveSelect,
} from '../../../helpers/automationDrag';
import { startMouseDrag } from '../../../helpers/mouseDrag';
import { AutomationLaneRow } from '../AutomationLaneRow';

const {
    mockWorkspaceStoreRef,
    mockTimelineEditingStoreRef,
    mockTransportStoreRef,
    mockWorkspaceState,
    mockTimelineEditingState,
    mockTransportState,
    mockCaptureGestureBeat,
    mockGridProps,
} = vi.hoisted(() => ({
    mockGridProps: vi.fn(),
    mockWorkspaceStoreRef: {},
    mockTimelineEditingStoreRef: {},
    mockTransportStoreRef: {},
    mockWorkspaceState: { activeTool: 'pointer' },
    mockTimelineEditingState: { snapValue: 1 },
    mockTransportState: { playheadPosition: 0 },
    mockCaptureGestureBeat: vi.fn(() => 0),
}));

vi.mock('#/utils/Styles/cn', () => ({
    cn: (...inputs: (string | undefined | null | false | Record<string, boolean>)[]) => {
        const classes: string[] = [];
        for (const input of inputs) {
            if (typeof input === 'string') {
                classes.push(input);
            } else if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
                for (const [key, value] of Object.entries(input)) {
                    if (value) {
                        classes.push(key);
                    }
                }
            }
        }
        return classes.join(' ');
    },
}));

vi.mock('../AutomationLaneHeader', () => ({
    AutomationLaneHeader: (props: { currentValue: number | null; onCollapse?: () => void }) => (
        <div data-testid="lane-header" data-current-value={String(props.currentValue)}>
            Header
            {props.onCollapse ? (
                <button type="button" onClick={props.onCollapse}>
                    collapse-lane
                </button>
            ) : null}
        </div>
    ),
}));

vi.mock('../AutomationLaneControls', () => ({
    AutomationLaneControls: (props: {
        onZoomToUsedRange: () => void;
        onToggleVisibility: () => void;
        onClose: () => void;
    }) => (
        <div data-testid="lane-controls">
            <button onClick={props.onZoomToUsedRange}>zoom-used-range</button>
            <button onClick={props.onToggleVisibility}>toggle-visibility</button>
            <button onClick={props.onClose}>close-lane</button>
        </div>
    ),
}));

vi.mock('../AutomationContextMenu', () => ({
    AutomationContextMenu: (props: {
        beat: number;
        section: 'curve' | 'shape' | null;
        onCurveSelect: (curve: string) => void;
        onShapeInsert: (shape: string) => void;
        onClose: () => void;
    }) => (
        <div data-testid="context-menu" data-beat={props.beat} data-section={String(props.section)}>
            <button onClick={() => props.onCurveSelect('exponential')}>select-curve</button>
            <button onClick={() => props.onShapeInsert('random')}>insert-shape</button>
            <button onClick={props.onClose}>close-menu</button>
        </div>
    ),
}));

vi.mock('../../../helpers/automationViewHelpers', () => ({
    LANE_HEIGHT: 120,
    buildCurvePath: vi.fn(() => ''),
}));

vi.mock('../../../helpers/automationLaneConstants', () => ({
    formatParameterValue: vi.fn((value: number) => `${value.toFixed(2)}`),
    formatParameterRange: vi.fn((min: number, max: number) => `${min}–${max}`),
}));

vi.mock('#/modules/Arrangement/presentations/views', () => ({
    TimelineLaneGrid: (props: Record<string, unknown>) => {
        mockGridProps(props);
        return null;
    },
}));

vi.mock('../../../helpers/automationDrag', () => ({
    insertAutomationPointPreservingShape: vi.fn(() => true),
    onDrawMouseDown: vi.fn(),
    onRubberBandStart: vi.fn(),
    onTensionMouseDown: vi.fn(),
    onPointMouseDown: vi.fn(),
    applyCurveSelect: vi.fn(),
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((store: unknown, defaultValue?: unknown) => {
        if (store === mockWorkspaceStoreRef) {
            return mockWorkspaceState;
        }
        if (store === mockTimelineEditingStoreRef) {
            return mockTimelineEditingState;
        }
        if (store === mockTransportStoreRef) {
            return mockTransportState;
        }
        return defaultValue;
    }),
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    timelineEditingStore: mockTimelineEditingStoreRef,
}));

vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    transportStore: mockTransportStoreRef,
    captureGestureBeat: mockCaptureGestureBeat,
}));

vi.mock('#/modules/WorkspaceShell/stores', () => ({
    workspaceStore: mockWorkspaceStoreRef,
    defaultWorkspaceState: { activeTool: 'pointer' },
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    interpolateAutomationValue: vi.fn(() => 0.5),
}));

vi.mock('#/modules/Automation/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/useCases')>()),
    addAutomationPoint: vi.fn(),
    removeAutomationPoint: vi.fn(),
    toggleAutomationVisibility: vi.fn(),
    removeAutomationLane: vi.fn(),
    restoreAutomationLanes: vi.fn(),
    deleteSelectedPoints: vi.fn(),
    adjustYZoom: vi.fn(),
    zoomToUsedRange: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
    pushUndoEntry: vi.fn(),
}));

describe('AutomationLaneRow', () => {
    const defaultProps = {
        lane: {
            id: 'lane-1',
            trackId: 'track-1',
            parameterId: 'volume',
            parameterName: 'Volume',
            minValue: 0,
            maxValue: 1,
            points: [] as AutomationPoint[],
            objects: [] as AutomationLane['objects'],
            visible: true,
            enabled: true,
            collapsed: false,
        },
        trackColor: '#ff0000',
        pixelsPerBeat: 12,
        scrollX: 0,
        containerWidth: 800,
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mockWorkspaceState.activeTool = 'pointer';
        mockTimelineEditingState.snapValue = 1;
        mockTransportState.playheadPosition = 0;
        playheadPositionRef.current = 0;
        mockCaptureGestureBeat.mockReturnValue(0);
    });

    afterEach(() => {
        playheadPositionRef.current = 0;
        automationStore.set({ lanes: [] });
    });

    it('should render without crashing', () => {
        render(<AutomationLaneRow {...defaultProps} />);
        expect(screen.getByTestId('lane-header')).toBeInTheDocument();
    });

    it('keeps a press and drag on the lane from selecting its words', () => {
        render(<AutomationLaneRow {...defaultProps} />);

        expect(screen.getByRole('group', { name: /automation lane$/ })).toHaveClass('select-none');
    });

    it('should render lane header', () => {
        render(<AutomationLaneRow {...defaultProps} />);
        expect(screen.getByTestId('lane-header')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'collapse-lane' })).not.toBeInTheDocument();
    });

    it('should forward onCollapse to the lane header when provided', () => {
        const onCollapse = vi.fn();
        render(<AutomationLaneRow {...defaultProps} onCollapse={onCollapse} />);

        fireEvent.click(screen.getByRole('button', { name: 'collapse-lane' }));
        expect(onCollapse).toHaveBeenCalledTimes(1);
    });

    it('should render lane controls', () => {
        render(<AutomationLaneRow {...defaultProps} />);
        expect(screen.getByTestId('lane-controls')).toBeInTheDocument();
    });

    it('should render SVG element', () => {
        render(<AutomationLaneRow {...defaultProps} />);
        const svg = document.querySelector('svg');
        expect(svg).toBeInTheDocument();
    });

    it('should apply correct height', () => {
        const { container } = render(<AutomationLaneRow {...defaultProps} />);
        const laneDiv = container.firstChild as HTMLElement;
        expect(laneDiv).toHaveStyle({ height: '120px' });
    });

    it('should set tabindex for keyboard navigation', () => {
        const { container } = render(<AutomationLaneRow {...defaultProps} />);
        const laneDiv = container.firstChild as HTMLElement;
        expect(laneDiv).toHaveAttribute('tabIndex', '0');
    });

    it('should wire the lane controls callbacks to the zoom, visibility, and removal use cases', () => {
        render(<AutomationLaneRow {...defaultProps} />);

        fireEvent.click(screen.getByText('zoom-used-range'));
        expect(zoomToUsedRange).toHaveBeenCalledWith('lane-1');

        fireEvent.click(screen.getByText('toggle-visibility'));
        expect(toggleAutomationVisibility).toHaveBeenCalledWith('lane-1');

        // The X removes the lane (DAW convention: close = remove) — it is a
        // distinct action from the eye, which only hides it. Before this fix
        // both buttons called `toggleAutomationVisibility`.
        fireEvent.click(screen.getByText('close-lane'));
        expect(removeAutomationLane).toHaveBeenCalledWith('lane-1');
        expect(toggleAutomationVisibility).toHaveBeenCalledTimes(1);
    });

    it('closing a lane pushes an undo entry whose undo restores the lane with its points', () => {
        const lane: AutomationLane = {
            ...defaultProps.lane,
            points: [
                { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
                { beat: 4, value: 0.6, curve: 'linear', tension: 0 },
            ],
        };
        automationStore.set({ lanes: [lane] });
        render(<AutomationLaneRow {...defaultProps} lane={lane} />);

        fireEvent.click(screen.getByText('close-lane'));

        expect(removeAutomationLane).toHaveBeenCalledWith('lane-1');
        expect(pushUndoEntry).toHaveBeenCalledWith(
            'Remove automation lane',
            expect.any(Function),
            expect.any(Function)
        );

        const [, undoFn, redoFn] = vi.mocked(pushUndoEntry).mock.calls[0]!;

        undoFn();
        expect(restoreAutomationLanes).toHaveBeenCalledWith(
            [expect.objectContaining({ id: 'lane-1', points: lane.points })],
            ['lane-1']
        );

        redoFn();
        expect(removeAutomationLane).toHaveBeenCalledTimes(2);
    });

    it('cancels an in-flight drag when the row unmounts mid-gesture', () => {
        const cancelDrag = vi.fn();
        vi.mocked(onRubberBandStart).mockReturnValue(cancelDrag);

        const { container, unmount } = render(<AutomationLaneRow {...defaultProps} />);
        const svg = container.querySelector('svg')!;
        fireEvent.mouseDown(svg, { button: 0 });

        expect(cancelDrag).not.toHaveBeenCalled();
        unmount();
        expect(cancelDrag).toHaveBeenCalledTimes(1);
    });

    it('does not throw on unmount when no drag was ever started', () => {
        const { unmount } = render(<AutomationLaneRow {...defaultProps} />);
        expect(() => unmount()).not.toThrow();
    });

    it('should render breakpoint nodes only for in-viewport points, without curve letters', () => {
        const lane: AutomationLane = {
            ...defaultProps.lane,
            points: [
                { beat: 0, value: 0.2, curve: 'exponential', tension: 0 },
                { beat: 8, value: 0.6, curve: 'linear', tension: 0 },
                { beat: 100, value: 0.9, curve: 'linear', tension: 0 },
            ],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);

        expect(container.querySelectorAll('[data-auto-point]')).toHaveLength(2);
        expect(screen.queryByText('E')).not.toBeInTheDocument();
    });

    /**
     * The Y axis of a *legacy* gain lane — one authored before the fader gained
     * its `+6 dB` of headroom, so it stores `maxValue: 1` and keeps it, since
     * rewriting that durable scalar reads as document corruption. The unzoomed
     * axis top is derived instead, and it has to be: drawn on the stored
     * ceiling, unity would sit pinned at the very top of the lane with no room
     * above it, and every point `paintDrawPoint` now writes into the headroom
     * would render off the axis.
     *
     * `LANE_HEIGHT` is mocked to 120 here, and `valueToY` is
     * `120 - normalized * 102 - 9`. On the stored ceiling unity normalizes to
     * `1` and lands at `y = 9`; on the derived one it normalizes to
     * `1 / FADER_MAX_GAIN` and lands near the middle of the lane.
     */
    it('scales a legacy gain lane on the derived ceiling, leaving room above unity', () => {
        const lane: AutomationLane = {
            ...defaultProps.lane,
            parameterId: 'gain',
            maxValue: 1,
            points: [{ beat: 0, value: 1, curve: 'linear', tension: 0 }],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);

        const node = container.querySelector('[data-auto-point] circle');
        const expectedY = 120 - (1 / FADER_MAX_GAIN) * 102 - 9;

        expect(Number(node?.getAttribute('cy'))).toBeCloseTo(expectedY, 5);
        // The stored-ceiling scale would pin unity to the top of the lane.
        expect(expectedY).toBeGreaterThan(9);
    });

    it('should surface the interpolated current value at the playhead for before/between/after cases', () => {
        const lane: AutomationLane = {
            ...defaultProps.lane,
            points: [
                { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
                { beat: 8, value: 0.8, curve: 'linear', tension: 0 },
            ],
        };

        // The store is pinned to a beat that would select the "after" branch for
        // every case, so these assertions only hold if the row reads the
        // high-frequency ref instead. Each case remounts: the ref is invisible to
        // React, so a bare rerender would replay the Compiler's memoized output.
        mockTransportState.playheadPosition = 100;

        const cases: { beat: number; expected: string }[] = [
            { beat: -5, expected: '0.2' },
            { beat: 4, expected: '0.5' },
            { beat: 100, expected: '0.8' },
        ];

        for (const testCase of cases) {
            playheadPositionRef.current = testCase.beat;
            const { unmount } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);
            expect(screen.getByTestId('lane-header')).toHaveAttribute('data-current-value', testCase.expected);
            unmount();
        }
    });

    it('should render in-view automation objects with their name and pool icon, filtering out-of-view objects', () => {
        const lane: AutomationLane = {
            ...defaultProps.lane,
            objects: [
                { id: 'obj-1', laneId: 'lane-1', startBeat: 0, endBeat: 8, points: [], name: 'ObjA', poolId: 'pool-1' },
                { id: 'obj-2', laneId: 'lane-1', startBeat: 200, endBeat: 210, points: [], name: 'ObjB' },
            ],
        };
        render(<AutomationLaneRow {...defaultProps} lane={lane} />);

        expect(screen.getByRole('img', { name: 'Linked object' })).toBeInTheDocument();
        expect(screen.queryByText('ObjB')).not.toBeInTheDocument();
    });

    it('should render a solid zero line only when the value range crosses zero', () => {
        const laneCrossingZero = { ...defaultProps.lane, minValue: -1, maxValue: 1 };
        const { container, rerender } = render(<AutomationLaneRow {...defaultProps} lane={laneCrossingZero} />);
        const zeroLine = container.querySelector('[data-zero-line]');
        expect(zeroLine).toHaveAttribute('y', '60');
        expect(zeroLine).toHaveAttribute('height', '1');

        const lanePositiveOnly = { ...defaultProps.lane, minValue: 0, maxValue: 1 };
        rerender(<AutomationLaneRow {...defaultProps} lane={lanePositiveOnly} />);
        expect(container.querySelector('[data-zero-line]')).not.toBeInTheDocument();
    });

    it('ends the fill of a lane that crosses zero on the zero line, not on the lane edge', () => {
        const lane: AutomationLane = {
            ...defaultProps.lane,
            parameterId: 'pan',
            minValue: -1,
            maxValue: 1,
            points: [
                { beat: 0, value: 0.5, curve: 'linear', tension: 0 },
                { beat: 4, value: 1, curve: 'linear', tension: 0 },
            ],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);

        expect(container.querySelector('[data-curve-fill]')?.getAttribute('d')).toContain('L 48 60 L 0 60 Z');
    });

    it('draws a segment that starts before the view and ends after it', () => {
        const lane: AutomationLane = {
            ...defaultProps.lane,
            points: [
                { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
                { beat: 400, value: 0.8, curve: 'linear', tension: 0 },
            ],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} scrollX={1200} />);

        expect(container.querySelectorAll('[data-curve-segment]')).toHaveLength(1);
        expect(container.querySelectorAll('[data-auto-point]')).toHaveLength(0);
    });

    it('keeps the path node of each later segment when a point is inserted before it', () => {
        const points: AutomationPoint[] = [
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { beat: 4, value: 0.8, curve: 'linear', tension: 0 },
            { beat: 8, value: 0.4, curve: 'linear', tension: 0 },
            { beat: 12, value: 0.6, curve: 'linear', tension: 0 },
        ];
        const { container, rerender } = render(
            <AutomationLaneRow {...defaultProps} lane={{ ...defaultProps.lane, points }} />
        );
        const before = Array.from(container.querySelectorAll('[data-curve-segment]'));

        const inserted: AutomationPoint = { beat: 2, value: 0.5, curve: 'linear', tension: 0 };
        const edited = [...points.slice(0, 1), inserted, ...points.slice(1)];
        rerender(<AutomationLaneRow {...defaultProps} lane={{ ...defaultProps.lane, points: edited }} />);
        const after = Array.from(container.querySelectorAll('[data-curve-segment]'));

        expect(after).toHaveLength(4);
        expect(after[2]).toBe(before[1]);
        expect(after[3]).toBe(before[2]);
    });

    // Each shape's value halfway along the segment differs from the average of its two ends.
    it.each([
        { name: 'exponential', shape: { curve: 'exponential', tension: 0.6 } },
        { name: 'negatively bent exponential', shape: { curve: 'exponential', tension: -0.6 } },
        { name: 'smooth', shape: { curve: 'smooth', tension: 0 } },
        { name: 'three-step stairs', shape: { curve: 'stairs', tension: 0, stairSteps: 3 } },
        { name: 'off-centre bezier', shape: { curve: 'bezier', tension: 0, cp1: { x: 0.1, y: 0.9 } } },
    ] as const)('sits the tension ring of a $name segment on the evaluated curve', ({ shape }) => {
        const first: AutomationPoint = { beat: 0, value: 0.1, ...shape };
        const second: AutomationPoint = { beat: 8, value: 0.9, curve: 'linear', tension: 0 };
        const third: AutomationPoint = { beat: 12, value: 0.2, curve: 'linear', tension: 0 };
        const { container } = render(
            <AutomationLaneRow {...defaultProps} lane={{ ...defaultProps.lane, points: [first, second, third] }} />
        );

        const segment = { firstPoint: first, secondPoint: second, nextPoint: third };
        const value = evaluateAutomationCurve({ ...segment, beat: 4 });
        const ring = container.querySelector('[data-tension-handle] circle');
        expect(Number(ring?.getAttribute('cy'))).toBeCloseTo(120 - value * 102 - 9, 5);
        expect(ring).toHaveAttribute('cx', '48');
    });

    it('lifts a label over the graph for the point being dragged, in place of its resting label', () => {
        vi.mocked(onPointMouseDown).mockImplementationOnce((beat, _event, _lane, setDragPointBeat) => {
            setDragPointBeat(beat);
            return () => undefined;
        });
        const lane: AutomationLane = {
            ...defaultProps.lane,
            points: [{ beat: 8, value: 0.5, curve: 'linear', tension: 0 }],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);
        expect(container.querySelector('[data-point-value-label="resting"]')).toHaveTextContent('0.50');

        fireEvent.mouseDown(container.querySelector('[data-auto-point] circle')!, { button: 0 });

        const lifted = container.querySelector('[data-point-value-label="lifted"]');
        expect(lifted).toHaveTextContent('0.50');
        expect(lifted).toHaveStyle({ left: '85px' });
        expect(container.querySelector('[data-point-value-label="resting"]')).not.toBeInTheDocument();
    });

    it('lets the label beside a hovered point take the room its resting label held', () => {
        const lane: AutomationLane = {
            ...defaultProps.lane,
            points: [
                { beat: 8, value: 0.5, curve: 'linear', tension: 0 },
                { beat: 10, value: 0.5, curve: 'linear', tension: 0 },
            ],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);
        const readPlaces = (): (string | null)[][] =>
            Array.from(container.querySelectorAll('[data-point-value-label="resting"]'), (label) => [
                label.getAttribute('x'),
                label.getAttribute('y'),
            ]);
        expect(readPlaces()).toEqual([
            ['96', '77'],
            ['120', '52'],
        ]);

        fireEvent.mouseEnter(container.querySelector('[data-auto-point] circle')!);

        expect(readPlaces()).toEqual([['120', '77']]);
    });

    it('lifts the value of the last point on a beat, which is the one drawn on top', () => {
        const lane: AutomationLane = {
            ...defaultProps.lane,
            points: [
                { id: 'first', beat: 8, value: 0.2, curve: 'step', tension: 0 },
                { id: 'second', beat: 8, value: 0.8, curve: 'linear', tension: 0 },
            ],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);

        fireEvent.mouseEnter(container.querySelectorAll('[data-auto-point] circle:first-child')[1]!);

        expect(container.querySelector('[data-point-value-label="lifted"]')).toHaveTextContent('0.80');
        expect(container.querySelector('[data-point-value-label="resting"]')).toHaveTextContent('0.20');
    });

    it('labels neither at rest nor on hover a point zoomed out of the lane', () => {
        const lane: AutomationLane = {
            ...defaultProps.lane,
            viewMinValue: 0,
            viewMaxValue: 0.5,
            points: [{ beat: 8, value: 0.6, curve: 'linear', tension: 0 }],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);
        expect(container.querySelector('[data-point-value-label]')).not.toBeInTheDocument();

        fireEvent.mouseEnter(container.querySelector('[data-auto-point] circle')!);

        expect(container.querySelector('[data-point-value-label]')).not.toBeInTheDocument();
    });

    it('puts no resting label under the lane controls', () => {
        const lane: AutomationLane = {
            ...defaultProps.lane,
            points: [
                { beat: 30, value: 1, curve: 'linear', tension: 0 },
                { beat: 63, value: 1, curve: 'linear', tension: 0 },
            ],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);

        const resting = Array.from(container.querySelectorAll('[data-point-value-label="resting"]'));
        expect(resting.map((label) => label.getAttribute('x'))).toEqual(['360']);
    });

    it('puts no resting label under the lane heading', () => {
        const lane: AutomationLane = {
            ...defaultProps.lane,
            points: [
                { beat: 2, value: 1, curve: 'linear', tension: 0 },
                { beat: 30, value: 1, curve: 'linear', tension: 0 },
            ],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);

        const resting = Array.from(container.querySelectorAll('[data-point-value-label="resting"]'));
        expect(resting.map((label) => label.getAttribute('x'))).toEqual(['360']);
    });

    it('moves a resting label out of the room the selection count takes', () => {
        const lane: AutomationLane = {
            ...defaultProps.lane,
            points: [{ beat: 59, value: 1, curve: 'linear', tension: 0 }],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);
        const resting = () => container.querySelector('[data-point-value-label="resting"]');
        expect(resting()).toHaveAttribute('x', '708');

        fireEvent.keyDown(screen.getByRole('group', { name: 'Volume automation lane' }), { key: 'a', ctrlKey: true });

        expect(resting()).toHaveAttribute('x', '699');
    });

    it('dims the whole row of a disabled lane, even one with a single point', () => {
        const points: AutomationPoint[] = [{ beat: 8, value: 0.5, curve: 'linear', tension: 0 }];
        const lane: AutomationLane = { ...defaultProps.lane, points };
        const { rerender } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);
        const row = screen.getByRole('group', { name: 'Volume automation lane' });
        expect(row).not.toHaveClass('opacity-50');

        rerender(<AutomationLaneRow {...defaultProps} lane={{ ...lane, enabled: false }} />);

        expect(row).toHaveClass('opacity-50');
    });

    it('draws the curve of a disabled lane as one dashed path across its stretches', () => {
        const points: AutomationPoint[] = [
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { beat: 4, value: 0.5, curve: 'linear', tension: 0 },
            { beat: 8, value: 0.8, curve: 'linear', tension: 0 },
        ];
        const lane: AutomationLane = { ...defaultProps.lane, points, enabled: false };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);

        expect(container.querySelectorAll('[data-curve-outline]')).toHaveLength(1);
        expect(container.querySelector('[data-curve-outline]')).toHaveAttribute('stroke-dasharray', '4 4');
        expect(container.querySelectorAll('[data-curve-segment]')).toHaveLength(0);
    });

    it.each([
        { side: 'above', viewMinValue: 0, viewMaxValue: 0.3, ringY: '9' },
        { side: 'below', viewMinValue: 0.95, viewMaxValue: 1, ringY: '111' },
    ])('keeps a tension ring in reach when its curve is zoomed out $side the lane', (testCase) => {
        const lane: AutomationLane = {
            ...defaultProps.lane,
            viewMinValue: testCase.viewMinValue,
            viewMaxValue: testCase.viewMaxValue,
            points: [
                { beat: 0, value: 0.8, curve: 'exponential', tension: 0.5 },
                { beat: 8, value: 0.9, curve: 'linear', tension: 0 },
            ],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);

        expect(container.querySelector('[data-tension-handle] circle')).toHaveAttribute('cy', testCase.ringY);
    });

    it('keeps the lifted label inside the lane when a point is dragged past the right edge', () => {
        vi.mocked(onPointMouseDown).mockImplementationOnce((beat, _event, _lane, setDragPointBeat) => {
            setDragPointBeat(beat);
            return () => undefined;
        });
        const lane: AutomationLane = {
            ...defaultProps.lane,
            points: [{ beat: 68, value: 0.5, curve: 'linear', tension: 0 }],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);

        fireEvent.mouseDown(container.querySelector('[data-auto-point] circle')!, { button: 0 });

        expect(container.querySelector('[data-point-value-label="lifted"]')).toHaveStyle({ left: '789px' });
    });

    it('keeps the lifted label in view when a point is dragged past the left edge', () => {
        vi.mocked(onPointMouseDown).mockImplementationOnce((beat, _event, _lane, setDragPointBeat) => {
            setDragPointBeat(beat);
            return () => undefined;
        });
        const lane: AutomationLane = {
            ...defaultProps.lane,
            points: [{ beat: 0, value: 0.5, curve: 'linear', tension: 0 }],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} scrollX={12} />);

        fireEvent.mouseDown(container.querySelector('[data-auto-point] circle')!, { button: 0 });

        expect(container.querySelector('[data-point-value-label="lifted"]')).toHaveStyle({ left: '11px' });
    });

    it('puts the lifted label on the right of a point near the left edge', () => {
        const lane: AutomationLane = {
            ...defaultProps.lane,
            points: [{ beat: 1, value: 0.5, curve: 'linear', tension: 0 }],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);

        fireEvent.mouseEnter(container.querySelector('[data-auto-point] circle')!);

        const lifted = container.querySelector('[data-point-value-label="lifted"]');
        expect(lifted).toHaveAttribute('data-side', 'right');
        expect(lifted).toHaveStyle({ left: '23px' });
    });

    it('rules the grid for the beats in view', () => {
        render(<AutomationLaneRow {...defaultProps} scrollX={120} />);

        expect(mockGridProps).toHaveBeenLastCalledWith(
            expect.objectContaining({ viewportStartBeat: 10, pixelsPerBeat: 12, width: 800, height: 120 })
        );
    });

    it('shows the tension beside the ring while it is dragged', () => {
        vi.mocked(onTensionMouseDown).mockImplementationOnce((point, _event, _lane, setTensionDrag) => {
            setTensionDrag({ beat: point.beat, initialTension: 0.5 });
            return () => undefined;
        });
        const lane: AutomationLane = {
            ...defaultProps.lane,
            points: [
                { beat: 0, value: 0.2, curve: 'exponential', tension: 0.5 },
                { beat: 8, value: 0.8, curve: 'linear', tension: 0 },
            ],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);

        fireEvent.mouseDown(container.querySelector('[data-tension-handle] circle')!, { button: 0 });

        expect(container.querySelector('[data-point-value-label="lifted"]')).toHaveTextContent('+0.50');
    });

    it('shows a negative tension with its own sign', () => {
        vi.mocked(onTensionMouseDown).mockImplementationOnce((point, _event, _lane, setTensionDrag) => {
            setTensionDrag({ beat: point.beat, initialTension: -0.5 });
            return () => undefined;
        });
        const lane: AutomationLane = {
            ...defaultProps.lane,
            points: [
                { beat: 0, value: 0.2, curve: 'exponential', tension: -0.5 },
                { beat: 8, value: 0.8, curve: 'linear', tension: 0 },
            ],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);

        fireEvent.mouseDown(container.querySelector('[data-tension-handle] circle')!, { button: 0 });

        expect(container.querySelector('[data-point-value-label="lifted"]')).toHaveTextContent(/^-0\.50$/);
    });

    const laneColors: [string, string][] = [
        ['oklch(68% 0.2 35)', 'color(srgb 0.9820864704176763 0.36405267377489753 0.20998414195420012)'],
        ['#579aca', 'color(srgb 0.3411764705882353 0.6039215686274509 0.792156862745098)'],
        ['var(--color-palette-steel)', 'var(--color-palette-steel)'],
    ];
    const asDrawn = (drawn: string): string =>
        `oklch(from color-mix(in oklab, ${drawn} 62%, var(--color-mixer-track-mark-mix)) clamp(var(--automation-line-min-lightness), l, var(--automation-line-max-lightness)) c h)`;

    it.each(laneColors)(
        'paints a bounded automation object with its lane color %s at the original opacity',
        (trackColor, drawn) => {
            const lane = {
                ...defaultProps.lane,
                objects: [
                    {
                        id: 'object-1',
                        laneId: defaultProps.lane.id,
                        startBeat: 2,
                        endBeat: 6,
                        name: 'Bounded gain',
                        points: [],
                        loopLength: 2,
                    },
                ],
            };
            render(<AutomationLaneRow {...defaultProps} lane={lane} trackColor={trackColor} />);

            const region = screen.getByText('Bounded gain').closest('g')?.querySelector('rect');
            const lineColor = asDrawn(drawn);
            expect(region).toHaveAttribute('fill', lineColor);
            expect(Number(region?.getAttribute('fill-opacity'))).toBeCloseTo(8 / 255, 10);
            expect(region).toHaveAttribute('stroke', lineColor);
            expect(region).not.toHaveAttribute('stroke-opacity');
            expect(region).toHaveAttribute('stroke-dasharray', '6 3');
            expect(region).toHaveAttribute('x', '24');
            expect(region).toHaveAttribute('width', '48');
        }
    );

    it.each(laneColors)('paints the marquee with its lane color %s and a translucent interior', (trackColor, drawn) => {
        vi.mocked(onRubberBandStart).mockImplementationOnce((_event, _lane, changeBand) => {
            changeBand({ x1: 40, y1: 45, x2: 15, y2: 10 });
            return () => undefined;
        });
        const { container } = render(<AutomationLaneRow {...defaultProps} trackColor={trackColor} />);
        fireEvent.mouseDown(container.querySelector('svg')!, { button: 0 });
        const band = container.querySelector('[data-rubber-band]');
        expect(band).toHaveAttribute('fill', asDrawn(drawn));
        expect(band).toHaveAttribute('fill-opacity', '0.1');
        expect(band).not.toHaveAttribute('stroke-dasharray');
    });

    it('should dispatch draw or rubber-band handlers based on the active tool and ignore secondary buttons', () => {
        const { container, rerender } = render(<AutomationLaneRow {...defaultProps} />);
        const svg = container.querySelector('svg')!;

        fireEvent.mouseDown(svg, { button: 1 });
        expect(onDrawMouseDown).not.toHaveBeenCalled();
        expect(onRubberBandStart).not.toHaveBeenCalled();

        fireEvent.mouseDown(svg, { button: 0 });
        expect(onRubberBandStart).toHaveBeenCalledTimes(1);
        expect(onRubberBandStart).toHaveBeenCalledWith(
            expect.anything(),
            defaultProps.lane,
            expect.any(Function),
            expect.any(Function),
            expect.anything()
        );
        expect(onDrawMouseDown).not.toHaveBeenCalled();

        mockWorkspaceState.activeTool = 'draw';
        rerender(<AutomationLaneRow {...defaultProps} />);
        fireEvent.mouseDown(svg, { button: 0 });
        expect(onDrawMouseDown).toHaveBeenCalledWith(expect.anything(), defaultProps.lane, 1, expect.anything());
    });

    it('should open a shape context menu on right-click and invoke curve/shape selection through it', () => {
        const { container } = render(<AutomationLaneRow {...defaultProps} />);
        const svg = container.querySelector('svg')!;
        svg.getBoundingClientRect = vi.fn(() => ({
            left: 0,
            top: 0,
            right: 800,
            bottom: 120,
            width: 800,
            height: 120,
            x: 0,
            y: 0,
            toJSON: () => ({}),
        }));

        fireEvent.contextMenu(svg, { clientX: 120, clientY: 20 });
        const menu = screen.getByTestId('context-menu');
        expect(menu).toHaveAttribute('data-section', 'shape');
        expect(menu).toHaveAttribute('data-beat', '10');

        fireEvent.click(screen.getByText('select-curve'));
        expect(applyCurveSelect).toHaveBeenCalledWith('lane-1', 10, 'exponential');
        expect(screen.queryByTestId('context-menu')).not.toBeInTheDocument();

        fireEvent.contextMenu(svg, { clientX: 120, clientY: 20 });
        fireEvent.click(screen.getByText('insert-shape'));
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            {
                type: 'insertAutomationLanePoints',
                payload: {
                    laneId: 'lane-1',
                    owner: { trackId: 'track-1', parameterId: 'volume' },
                    insertion: { kind: 'shape', shape: 'random', startBeat: 10, endBeat: 14 },
                },
            },
            expect.objectContaining({ authorizeFirstHandler: expect.any(Function) })
        );
    });

    it('should open a point context menu on right-click and remove the point with an undoable entry on double-click', () => {
        const lane: AutomationLane = {
            ...defaultProps.lane,
            points: [{ beat: 8, value: 0.5, curve: 'linear', tension: 0 }],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);

        const pointGroup = container.querySelector('[data-auto-point]')!;
        const captureCircle = pointGroup.querySelector('circle')!;

        fireEvent.contextMenu(captureCircle, { clientX: 5, clientY: 5 });
        const menu = screen.getByTestId('context-menu');
        expect(menu).toHaveAttribute('data-section', 'null');
        expect(menu).toHaveAttribute('data-beat', '8');

        fireEvent.doubleClick(captureCircle);
        expect(removeAutomationPoint).toHaveBeenCalledWith('lane-1', 8);
        expect(pushUndoEntry).toHaveBeenCalledWith(
            'Delete automation point',
            expect.any(Function),
            expect.any(Function)
        );

        const [, undoFn, redoFn] = vi.mocked(pushUndoEntry).mock.calls[0]!;
        undoFn();
        expect(addAutomationPoint).toHaveBeenCalledWith('lane-1', lane.points[0]);
        redoFn();
        expect(removeAutomationPoint).toHaveBeenCalledTimes(2);
    });

    it('should select all points on Ctrl+A and delete them on Delete, doing nothing without a selection', () => {
        const lane: AutomationLane = {
            ...defaultProps.lane,
            points: [
                { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
                { beat: 4, value: 0.6, curve: 'linear', tension: 0 },
            ],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);
        const laneDiv = container.firstChild as HTMLElement;

        fireEvent.keyDown(laneDiv, { key: 'Delete' });
        expect(deleteSelectedPoints).not.toHaveBeenCalled();

        fireEvent.keyDown(laneDiv, { key: 'a', ctrlKey: true });
        fireEvent.keyDown(laneDiv, { key: 'Delete' });
        expect(deleteSelectedPoints).toHaveBeenCalledWith('lane-1', [0, 4]);
    });

    it('forwards the rendered identity of each same-beat point to the drag owner', () => {
        const lane: AutomationLane = {
            ...defaultProps.lane,
            points: [
                { id: 'first', beat: 4, value: 0.2, curve: 'step', tension: 0 },
                { id: 'second', beat: 4, value: 0.8, curve: 'linear', tension: 0 },
            ],
        };
        const { container } = render(<AutomationLaneRow {...defaultProps} lane={lane} />);
        const circles = container.querySelectorAll('[data-auto-point] circle:first-child');
        expect(circles).toHaveLength(2);
        const first = circles[0];
        const second = circles[1];
        if (!first || !second) {
            throw new Error('Both rendered point hit targets are required');
        }
        fireEvent.mouseDown(first, { button: 0 });
        expect(onPointMouseDown).toHaveBeenLastCalledWith(
            4,
            expect.anything(),
            lane,
            expect.any(Function),
            expect.any(Function),
            expect.anything(),
            'first',
            []
        );
        fireEvent.mouseDown(second, { button: 0 });
        expect(onPointMouseDown).toHaveBeenLastCalledWith(
            4,
            expect.anything(),
            lane,
            expect.any(Function),
            expect.any(Function),
            expect.anything(),
            'second',
            []
        );
    });

    describe('Escape and the point selection', () => {
        const laneWithPoints: AutomationLane = {
            ...defaultProps.lane,
            points: [
                { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
                { beat: 4, value: 0.6, curve: 'linear', tension: 0 },
            ],
        };

        // A drag the case left running would keep the drag mark set and mask the no-drag cases.
        afterEach(() => {
            fireEvent.mouseUp(window);
            expect(isDragGestureActive()).toBe(false);
        });

        const hasSelection = (laneDiv: HTMLElement): boolean => {
            vi.mocked(deleteSelectedPoints).mockClear();
            fireEvent.keyDown(laneDiv, { key: 'Delete' });
            return vi.mocked(deleteSelectedPoints).mock.calls.length > 0;
        };

        it('clears the selection on Escape when no drag is live', () => {
            const { container } = render(<AutomationLaneRow {...defaultProps} lane={laneWithPoints} />);
            const laneDiv = container.firstChild as HTMLElement;

            fireEvent.keyDown(laneDiv, { key: 'a', ctrlKey: true });
            fireEvent.keyDown(laneDiv, { key: 'Escape' });

            expect(hasSelection(laneDiv)).toBe(false);
        });

        it('cancels a live point drag on Escape and keeps the selection being dragged', () => {
            const onCancel = vi.fn();
            const onUp = vi.fn();
            vi.mocked(onPointMouseDown).mockImplementation(() => startMouseDrag(vi.fn(), onUp, onCancel));
            const { container } = render(<AutomationLaneRow {...defaultProps} lane={laneWithPoints} />);
            const laneDiv = container.firstChild as HTMLElement;

            fireEvent.keyDown(laneDiv, { key: 'a', ctrlKey: true });
            const captureCircle = container.querySelector('[data-auto-point] circle')!;
            fireEvent.mouseDown(captureCircle, { button: 0 });

            fireEvent.keyDown(laneDiv, { key: 'Escape' });

            expect(onCancel).toHaveBeenCalledTimes(1);
            expect(onUp).not.toHaveBeenCalled();
            expect(hasSelection(laneDiv)).toBe(true);
        });

        it('keeps the selection when a held Escape auto-repeats after it cancelled the drag', () => {
            const onCancel = vi.fn();
            vi.mocked(onPointMouseDown).mockImplementation(() => startMouseDrag(vi.fn(), vi.fn(), onCancel));
            const { container } = render(<AutomationLaneRow {...defaultProps} lane={laneWithPoints} />);
            const laneDiv = container.firstChild as HTMLElement;

            fireEvent.keyDown(laneDiv, { key: 'a', ctrlKey: true });
            fireEvent.mouseDown(container.querySelector('[data-auto-point] circle')!, { button: 0 });

            fireEvent.keyDown(laneDiv, { key: 'Escape' });
            fireEvent.keyDown(laneDiv, { key: 'Escape', repeat: true });

            expect(onCancel).toHaveBeenCalledTimes(1);
            expect(hasSelection(laneDiv)).toBe(true);
        });

        it.each([['shiftKey'], ['ctrlKey'], ['altKey'], ['metaKey']] as const)(
            'keeps the selection and the drag when Escape is pressed with %s during a live drag',
            (modifier) => {
                const onCancel = vi.fn();
                vi.mocked(onPointMouseDown).mockImplementation(() => startMouseDrag(vi.fn(), vi.fn(), onCancel));
                const { container } = render(<AutomationLaneRow {...defaultProps} lane={laneWithPoints} />);
                const laneDiv = container.firstChild as HTMLElement;

                fireEvent.keyDown(laneDiv, { key: 'a', ctrlKey: true });
                fireEvent.mouseDown(container.querySelector('[data-auto-point] circle')!, { button: 0 });

                fireEvent.keyDown(laneDiv, { key: 'Escape', [modifier]: true });

                expect(onCancel).not.toHaveBeenCalled();
                expect(hasSelection(laneDiv)).toBe(true);
            }
        );

        it('keeps the selection on a repeating Escape when no drag is live', () => {
            const { container } = render(<AutomationLaneRow {...defaultProps} lane={laneWithPoints} />);
            const laneDiv = container.firstChild as HTMLElement;

            fireEvent.keyDown(laneDiv, { key: 'a', ctrlKey: true });
            fireEvent.keyDown(laneDiv, { key: 'Escape', repeat: true });

            expect(hasSelection(laneDiv)).toBe(true);
        });

        it.each([['shiftKey'], ['ctrlKey'], ['altKey'], ['metaKey']] as const)(
            'keeps the selection on Escape pressed with %s when no drag is live',
            (modifier) => {
                const { container } = render(<AutomationLaneRow {...defaultProps} lane={laneWithPoints} />);
                const laneDiv = container.firstChild as HTMLElement;

                fireEvent.keyDown(laneDiv, { key: 'a', ctrlKey: true });
                fireEvent.keyDown(laneDiv, { key: 'Escape', [modifier]: true });

                expect(hasSelection(laneDiv)).toBe(true);
            }
        );

        it('clears the selection again on an Escape pressed after the drag ended', () => {
            vi.mocked(onPointMouseDown).mockImplementation(() => startMouseDrag(vi.fn(), vi.fn(), vi.fn()));
            const { container } = render(<AutomationLaneRow {...defaultProps} lane={laneWithPoints} />);
            const laneDiv = container.firstChild as HTMLElement;

            fireEvent.keyDown(laneDiv, { key: 'a', ctrlKey: true });
            fireEvent.mouseDown(container.querySelector('[data-auto-point] circle')!, { button: 0 });
            fireEvent.mouseUp(window);
            fireEvent.keyDown(laneDiv, { key: 'Escape' });

            expect(hasSelection(laneDiv)).toBe(false);
        });
    });

    it('should adjust Y zoom on alt+wheel and ignore plain wheel scrolling', () => {
        const { container } = render(<AutomationLaneRow {...defaultProps} />);
        const laneDiv = container.firstChild as HTMLElement;

        fireEvent.wheel(laneDiv, { deltaY: 10 });
        expect(adjustYZoom).not.toHaveBeenCalled();

        fireEvent.wheel(laneDiv, { deltaY: 10, altKey: true });
        expect(adjustYZoom).toHaveBeenCalledWith('lane-1', -1);

        fireEvent.wheel(laneDiv, { deltaY: -10, altKey: true });
        expect(adjustYZoom).toHaveBeenCalledWith('lane-1', 1);
    });

    it('cancels the browser default when alt+wheel zooms the lane, and not otherwise', () => {
        // Same defect as the piano roll's ctrl+wheel: React registers `wheel`
        // at its root with `{ passive: true }`, so a `preventDefault()` inside
        // a JSX `onWheel` prop cannot stop the browser acting on the same
        // gesture. Plain wheel must stay cancellable so the lane still scrolls.
        const { container } = render(<AutomationLaneRow {...defaultProps} />);
        const laneDiv = container.firstChild as HTMLElement;

        const altEvent = new WheelEvent('wheel', { deltaY: 10, altKey: true, bubbles: true, cancelable: true });
        laneDiv.dispatchEvent(altEvent);
        expect(altEvent.defaultPrevented).toBe(true);
        expect(adjustYZoom).toHaveBeenCalledWith('lane-1', -1);

        const plainEvent = new WheelEvent('wheel', { deltaY: 10, bubbles: true, cancelable: true });
        laneDiv.dispatchEvent(plainEvent);
        expect(plainEvent.defaultPrevented).toBe(false);
    });

    it('renders the curve geometry the virgin-territory branch used to produce', () => {
        // Deleting the virgin-territory drawing branch had to be output-identical,
        // not assumed to be. Before the deletion this exact case was rendered
        // twice — flag on and flag off, against the REAL getAutomationRegions
        // rather than the [] stub above — and the two path sets asserted equal.
        // They were equal because that helper's default maxGap is Infinity: it
        // returned exactly one region spanning first point to last, so filtering
        // the visible points by it was a no-op. The snapshot below is the
        // geometry captured from that pre-deletion run, so this pins that the
        // surviving single builder still emits precisely the same thing.
        const points: AutomationPoint[] = [
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { beat: 4, value: 0.8, curve: 'linear', tension: 0 },
        ];

        const { container } = render(<AutomationLaneRow {...defaultProps} lane={{ ...defaultProps.lane, points }} />);
        const plainPaths = [...container.querySelectorAll('path')].map((node) => node.getAttribute('d'));

        const startY = 120 - 0.2 * 102 - 9;
        expect(plainPaths).toEqual([`M 0 ${startY}  L 48 111 L 0 111 Z`, `M 0 ${startY} `]);
    });

    describe('keyboard cursor at the playhead', () => {
        const getLane = () => screen.getByRole('group', { name: 'Volume automation lane' });

        // Each case gives the latest-value channel and the transport store
        // other beats than the gesture clock: the key press's beat is the
        // gesture clock's alone.
        it('inserts a shape-preserving point at the gesture beat on Enter and claims the key', () => {
            playheadPositionRef.current = 9;
            mockTransportState.playheadPosition = 2;
            mockCaptureGestureBeat.mockReturnValue(6);
            render(<AutomationLaneRow {...defaultProps} />);

            expect(fireEvent.keyDown(getLane(), { key: 'Enter' })).toBe(false);

            expect(insertAutomationPointPreservingShape).toHaveBeenCalledWith('lane-1', 6);
        });

        it('still claims Enter when the shape at the playhead refuses a point', () => {
            vi.mocked(insertAutomationPointPreservingShape).mockReturnValueOnce(false);
            render(<AutomationLaneRow {...defaultProps} />);

            expect(fireEvent.keyDown(getLane(), { key: 'Enter' })).toBe(false);
            expect(insertAutomationPointPreservingShape).toHaveBeenCalledTimes(1);
        });

        it.each([{ key: 'ContextMenu' }, { key: 'F10', shiftKey: true }])(
            'opens the shape menu at the gesture beat on $key',
            (keyInit) => {
                playheadPositionRef.current = 7;
                mockTransportState.playheadPosition = 1;
                mockCaptureGestureBeat.mockReturnValue(3);
                render(<AutomationLaneRow {...defaultProps} />);

                expect(fireEvent.keyDown(getLane(), keyInit)).toBe(false);

                const menu = screen.getByTestId('context-menu');
                expect(menu).toHaveAttribute('data-section', 'shape');
                expect(menu).toHaveAttribute('data-beat', '3');
                fireEvent.click(screen.getByText('insert-shape'));
                expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
                    {
                        type: 'insertAutomationLanePoints',
                        payload: {
                            laneId: 'lane-1',
                            owner: { trackId: 'track-1', parameterId: 'volume' },
                            insertion: { kind: 'shape', shape: 'random', startBeat: 3, endBeat: 7 },
                        },
                    },
                    expect.objectContaining({ authorizeFirstHandler: expect.any(Function) })
                );
            }
        );

        it('leaves Enter from inside the lane and modified Enter to their owners', () => {
            const { container } = render(<AutomationLaneRow {...defaultProps} />);

            expect(fireEvent.keyDown(container.querySelector('svg')!, { key: 'Enter' })).toBe(true);
            expect(fireEvent.keyDown(getLane(), { key: 'Enter', shiftKey: true })).toBe(true);
            expect(insertAutomationPointPreservingShape).not.toHaveBeenCalled();
        });

        it('starts no curve gesture for a press on the lane header', () => {
            render(<AutomationLaneRow {...defaultProps} />);

            fireEvent.mouseDown(screen.getByTestId('lane-header'), { button: 0 });
            fireEvent.contextMenu(screen.getByTestId('lane-header'));

            expect(onRubberBandStart).not.toHaveBeenCalled();
            expect(screen.queryByTestId('context-menu')).not.toBeInTheDocument();
        });
    });
});
