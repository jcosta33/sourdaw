import { type ReactElement } from 'react';

import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { useStore } from '#/infra/store/useStore';
import { automationStore } from '#/modules/Automation/stores';
import { clearUndoHistory, undoRecordingSettlementPort, undoReplayPreparationPort } from '#/modules/Command/useCases';

import { type AutomationLane, type AutomationPoint } from '../../../../models/AutomationViewTypes';
import { AutomationLaneRow } from '../AutomationLaneRow';

// 20px per beat; a lane value v of 0..1 sits at y = 91 - 82 * v.
const PIXELS_PER_BEAT = 20;
const CONTAINER_WIDTH = 400;

const makeLane = (points: AutomationPoint[]): AutomationLane => ({
    id: 'lane-1',
    trackId: 'track-1',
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

type View = { scrollX?: number; containerWidth?: number };

const Harness = ({ scrollX = 0, containerWidth = CONTAINER_WIDTH }: View): ReactElement | null => {
    const lane = useStore(automationStore, { lanes: [] }).lanes[0];
    if (!lane) {
        return null;
    }
    return (
        <TooltipProvider>
            <AutomationLaneRow
                lane={lane}
                trackColor="#579aca"
                pixelsPerBeat={PIXELS_PER_BEAT}
                scrollX={scrollX}
                containerWidth={containerWidth}
            />
        </TooltipProvider>
    );
};

const jumpPoints = (): AutomationPoint[] => [
    { id: 'start', beat: 0, value: 0.5, curve: 'linear', tension: 0 },
    { id: 'low', beat: 4, value: 0.25, curve: 'exponential', tension: 0.4 },
    { id: 'high', beat: 4, value: 0.75, curve: 's-curve', tension: -0.7 },
    { id: 'end', beat: 8, value: 0.5, curve: 'linear', tension: 0 },
];

/** The lane, and a way to move its view under a pointer that stays where it is. */
const renderScrollingLane = (points: AutomationPoint[], lane: Partial<AutomationLane> = {}) => {
    automationStore.set({ lanes: [{ ...makeLane(points), ...lane }] });
    const { container, rerender } = render(<Harness />);
    for (const svg of container.querySelectorAll('svg')) {
        svg.getBoundingClientRect = () => new DOMRect(0, 0, CONTAINER_WIDTH, 100);
    }
    return { container, show: (view: View) => rerender(<Harness {...view} />) };
};

const renderLane = (points: AutomationPoint[], lane: Partial<AutomationLane> = {}): HTMLElement =>
    renderScrollingLane(points, lane).container;

const hitTarget = (container: HTMLElement, selector: string, index: number): Element => {
    const element = container.querySelectorAll(`${selector} circle:first-child`)[index];
    if (!element) {
        throw new Error(`Expected hit target ${index} of ${selector}`);
    }
    return element;
};

const liftedLabel = (container: HTMLElement): HTMLElement => {
    const label = container.querySelector<HTMLElement>('[data-point-value-label="lifted"]');
    if (!label) {
        throw new Error('Expected a lifted label');
    }
    return label;
};

describe('AutomationLaneRow lifted label', () => {
    beforeEach(() => {
        clearUndoHistory();
        undoRecordingSettlementPort.setProvider(() => undefined);
        undoReplayPreparationPort.setProvider(() => null);
    });

    afterEach(() => {
        fireEvent.mouseUp(window);
        cleanup();
        clearUndoHistory();
        automationStore.set({ lanes: [] });
    });

    it.each([
        { name: 'with ids', lowerId: 'lower', upperId: 'upper' },
        { name: 'without ids', lowerId: undefined, upperId: undefined },
    ])('reads the lower of two points $name on one beat while it is hovered', ({ lowerId, upperId }) => {
        const container = renderLane([
            { id: lowerId, beat: 4, value: 0.25, curve: 'linear', tension: 0 },
            { id: upperId, beat: 4, value: 0.75, curve: 'linear', tension: 0 },
        ]);

        fireEvent.mouseEnter(hitTarget(container, '[data-auto-point]', 0));

        expect(liftedLabel(container)).toHaveTextContent('25R');
        expect(liftedLabel(container).style.top).toBe('70.5px');
    });

    it('reads the dragged point, not the later one whose beat it is dropped onto', () => {
        const container = renderLane([
            { id: 'moved', beat: 2, value: 0.5, curve: 'linear', tension: 0 },
            { id: 'stays', beat: 8, value: 0.75, curve: 'linear', tension: 0 },
        ]);

        fireEvent.mouseDown(hitTarget(container, '[data-auto-point]', 0), { button: 0, clientX: 40, clientY: 50 });
        fireEvent.mouseMove(window, { clientX: 160, clientY: 70.5 });
        expect(liftedLabel(container)).toHaveTextContent('25R');

        fireEvent.mouseMove(window, { clientX: 160, clientY: 50 });
        expect(liftedLabel(container)).toHaveTextContent('50R');
    });

    // The point is at x = 80: scrolled by 200 it is at -120, and a lane 60 wide ends 20 short of it.
    it.each([
        { edge: 'left', view: { scrollX: 200 } },
        { edge: 'right', view: { containerWidth: 60 } },
    ])('drops the value of a hovered point that left the view past the $edge edge', ({ view }) => {
        const { container, show } = renderScrollingLane([
            { id: 'only', beat: 4, value: 0.25, curve: 'linear', tension: 0 },
        ]);
        fireEvent.mouseEnter(hitTarget(container, '[data-auto-point]', 0));
        expect(liftedLabel(container)).toHaveTextContent('25R');

        show(view);

        expect(container.querySelector('[data-point-value-label="lifted"]')).toBeNull();
    });

    it('keeps the value of a hovered point the pointer can still reach past the edge', () => {
        const { container, show } = renderScrollingLane([
            { id: 'only', beat: 4, value: 0.25, curve: 'linear', tension: 0 },
        ]);
        fireEvent.mouseEnter(hitTarget(container, '[data-auto-point]', 0));

        // Its centre is now 10px left of the lane.
        show({ scrollX: 90 });

        expect(liftedLabel(container)).toHaveTextContent('25R');
    });

    it('keeps the value of a dragged point that left the view', () => {
        const { container, show } = renderScrollingLane([
            { id: 'only', beat: 4, value: 0.25, curve: 'linear', tension: 0 },
        ]);
        fireEvent.mouseDown(hitTarget(container, '[data-auto-point]', 0), { button: 0, clientX: 80, clientY: 70.5 });

        show({ scrollX: 200 });

        expect(liftedLabel(container)).toHaveTextContent('25R');
    });

    it('leaves out the resting label of the hovered point and no other on its beat', () => {
        const container = renderLane([
            { id: 'lower', beat: 10, value: 0.25, curve: 'linear', tension: 0 },
            { id: 'upper', beat: 10, value: 0.75, curve: 'linear', tension: 0 },
        ]);

        fireEvent.mouseEnter(hitTarget(container, '[data-auto-point]', 0));

        const resting = Array.from(container.querySelectorAll('[data-point-value-label="resting"]'), (label) =>
            String(label.textContent)
        );
        expect(resting).toEqual(['75R']);
    });

    it('reads the tension of a jump ring that lies apart at the edge of a zoomed lane', () => {
        // From 0.6 to 1 the value halfway up the jump is off range, so the ring of the jump is held at the lower edge.
        const container = renderLane(jumpPoints(), { viewMinValue: 0.6, viewMaxValue: 1 });

        fireEvent.mouseDown(hitTarget(container, '[data-tension-handle]', 0), { button: 0, clientX: 80, clientY: 91 });

        expect(liftedLabel(container)).toHaveTextContent('+0.40');
        expect(liftedLabel(container).style.left).toBe('69px');
        expect(liftedLabel(container).style.top).toBe('91px');
    });

    it('reads the tension of the ring being pressed on a jump', () => {
        const container = renderLane(jumpPoints());

        fireEvent.mouseDown(hitTarget(container, '[data-tension-handle]', 1), { button: 0, clientX: 80, clientY: 50 });

        expect(liftedLabel(container)).toHaveTextContent('-0.70');
    });
});
