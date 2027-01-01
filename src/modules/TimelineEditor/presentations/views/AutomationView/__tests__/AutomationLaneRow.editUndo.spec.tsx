import { type ReactElement } from 'react';

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { useStore } from '#/infra/store/useStore';
import { automationStore } from '#/modules/Automation/stores';
import { undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    redo,
    undo,
    undoRecordingSettlementPort,
    undoReplayPreparationPort,
} from '#/modules/Command/useCases';

import { type AutomationLane, type AutomationPoint } from '../../../../models/AutomationViewTypes';
import { AutomationLaneRow } from '../AutomationLaneRow';

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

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

const Harness = (): ReactElement | null => {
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
                scrollX={0}
                containerWidth={CONTAINER_WIDTH}
            />
        </TooltipProvider>
    );
};

const curveSurface = (container: HTMLElement): SVGSVGElement => {
    const svg = Array.from(container.querySelectorAll('svg')).find(
        (element) => element.querySelector('rect[fill="transparent"]') !== null
    );
    if (!svg) {
        throw new Error('Expected the automation curve SVG');
    }
    return svg;
};

const renderLane = (points: AutomationPoint[]): HTMLElement => {
    automationStore.set({ lanes: [makeLane(points)] });
    const { container } = render(<Harness />);
    curveSurface(container).getBoundingClientRect = () => new DOMRect(0, 0, CONTAINER_WIDTH, 100);
    return container;
};

const hitTarget = (container: HTMLElement, selector: string, index: number): Element => {
    const element = container.querySelectorAll(`${selector} circle:first-child`)[index];
    if (!element) {
        throw new Error(`Expected hit target ${index} of ${selector}`);
    }
    return element;
};

const pointTarget = (container: HTMLElement, index: number): Element =>
    hitTarget(container, '[data-auto-point]', index);

const tensionTarget = (container: HTMLElement): Element => hitTarget(container, '[data-tension-handle]', 0);

const storedPoints = (): AutomationPoint[] => automationStore.value?.lanes[0]?.points ?? [];

const undoCount = (): number => undoStore.value?.past.length ?? 0;

const undoLast = async (): Promise<void> => {
    await act(async () => {
        await undo();
    });
};

const redoLast = async (): Promise<void> => {
    await act(async () => {
        await redo();
    });
};

const pressDelete = (): void => {
    fireEvent.keyDown(screen.getByRole('group', { name: 'Pan automation lane' }), { key: 'Delete' });
};

const chooseCurve = (container: HTMLElement, label: string): void => {
    fireEvent.contextMenu(pointTarget(container, 0), { clientX: 40, clientY: 50 });
    fireEvent.click(screen.getByText(label));
};

const toggleSelection = (container: HTMLElement, index: number): void => {
    fireEvent.mouseDown(pointTarget(container, index), { button: 0, shiftKey: true });
};

/** Drags the first point, at beat 2, to the pointer position without releasing. */
const dragFirstPoint = (container: HTMLElement, clientX: number): void => {
    fireEvent.mouseDown(pointTarget(container, 0), { button: 0, clientX: 40, clientY: 50 });
    fireEvent.mouseMove(window, { clientX, clientY: 50 });
};

/** Selects the point, then drags it from beat 2 to beat 5 without releasing. */
const selectAndDrag = (container: HTMLElement): void => {
    toggleSelection(container, 0);
    dragFirstPoint(container, 100);
};

/** Drags the first point onto beat 8, where the second one sits, and releases. */
const dropOntoSecondPoint = (container: HTMLElement): void => {
    dragFirstPoint(container, 160);
    fireEvent.mouseUp(window, { clientX: 160, clientY: 50 });
};

const jumpPoints = (): AutomationPoint[] => [
    { id: 'start', beat: 0, value: 0.5, curve: 'linear', tension: 0 },
    { id: 'low', beat: 4, value: 0.25, curve: 'exponential', tension: 0.4 },
    { id: 'high', beat: 4, value: 0.75, curve: 's-curve', tension: -0.7 },
];

const neighbourPoints = (): AutomationPoint[] => [
    { id: 'bent', beat: 2, value: 0.5, curve: 'exponential', tension: 0.2 },
    { id: 'near', beat: 2.03, value: 0.6, curve: 's-curve', tension: -0.3 },
    { id: 'end', beat: 8, value: 0.9, curve: 'linear', tension: 0 },
];

const movePoints = (): AutomationPoint[] => [
    { id: 'moved', beat: 2, value: 0.5, curve: 'linear', tension: 0 },
    { id: 'stays', beat: 8, value: 0.75, curve: 'linear', tension: 0 },
];

/** Adds a third point, selects the first and drops it onto the second. */
const dropSelectedPointBesideThird = (): HTMLElement => {
    const third: AutomationPoint = { id: 'third', beat: 12, value: 0.5, curve: 'linear', tension: 0 };
    const container = renderLane([...movePoints(), third]);
    toggleSelection(container, 0);
    dropOntoSecondPoint(container);
    return container;
};

describe('AutomationLaneRow edit history', () => {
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

    describe('double-click delete', () => {
        it('brings back every point of a jump on undo and removes them again on redo', async () => {
            const container = renderLane(jumpPoints());

            fireEvent.doubleClick(pointTarget(container, 1));
            expect(storedPoints()).toEqual([jumpPoints()[0]]);

            await undoLast();
            expect(storedPoints()).toEqual(jumpPoints());

            await redoLast();
            expect(storedPoints()).toEqual([jumpPoints()[0]]);
        });

        it('brings back a lone point on undo', async () => {
            const container = renderLane(movePoints());

            fireEvent.doubleClick(pointTarget(container, 0));
            await undoLast();

            expect(storedPoints()).toEqual(movePoints());
        });
    });

    describe('tension drag', () => {
        it('refuses ambiguous legacy rings without changing points or history', () => {
            const points: AutomationPoint[] = [
                { beat: 2, value: 0.5, curve: 'exponential', tension: 0.2 },
                { beat: 2.03, value: 0.6, curve: 's-curve', tension: -0.3 },
                { id: 'end', beat: 8, value: 0.9, curve: 'linear', tension: 0 },
            ];
            const container = renderLane(points);
            fireEvent.mouseDown(tensionTarget(container), { button: 0, clientX: 40, clientY: 50 });
            fireEvent.mouseMove(window, { clientX: 40, clientY: 80 });
            fireEvent.mouseUp(window, { clientX: 40, clientY: 80 });
            expect(storedPoints()).toEqual(points);
            expect(undoCount()).toBe(0);
        });

        it('bends the outgoing point of a jump without changing nearby points', async () => {
            const points: AutomationPoint[] = [
                { id: 'near', beat: 3.97, value: 0.3, curve: 'exponential', tension: 0.25 },
                { id: 'low', beat: 4, value: 0.25, curve: 'exponential', tension: 0.2 },
                { id: 'high', beat: 4, value: 0.75, curve: 's-curve', tension: -0.6 },
                { id: 'end', beat: 8, value: 0.5, curve: 'linear', tension: 0 },
            ];
            const container = renderLane(points);
            const outgoing = Array.from(container.querySelectorAll('[data-tension-handle] circle:first-child')).find(
                (circle) => circle.getAttribute('cx') === '120'
            );
            if (!outgoing) {
                throw new Error('Expected the outgoing ring at beat 6');
            }

            fireEvent.mouseDown(outgoing, { button: 0, clientX: 120, clientY: 50 });
            fireEvent.mouseMove(window, { clientX: 120, clientY: 80 });
            fireEvent.mouseUp(window, { clientX: 120, clientY: 80 });
            const changed = points.map((point) => {
                if (point.id === 'high') {
                    return { ...point, tension: -0.3 };
                }
                return point;
            });
            expect(storedPoints()).toEqual(changed);
            expect(undoCount()).toBe(1);

            await undoLast();
            expect(storedPoints()).toEqual(points);
            await redoLast();
            expect(storedPoints()).toEqual(changed);
        });

        it('changes only the ring point and restores its tension on undo', async () => {
            const container = renderLane(neighbourPoints());

            fireEvent.mouseDown(tensionTarget(container), { button: 0, clientX: 40, clientY: 50 });
            fireEvent.mouseMove(window, { clientX: 40, clientY: 70 });
            fireEvent.mouseMove(window, { clientX: 40, clientY: 80 });
            fireEvent.mouseUp(window, { clientX: 40, clientY: 80 });
            const dragged = storedPoints();
            expect(dragged[0]?.tension).toBeCloseTo(0.5);
            expect(dragged[1]).toEqual(neighbourPoints()[1]);
            expect(undoCount()).toBe(1);

            await undoLast();
            expect(storedPoints()).toEqual(neighbourPoints());

            await redoLast();
            expect(storedPoints()).toEqual(dragged);
        });

        it('records nothing and changes nothing when the tension ends where it began', () => {
            const container = renderLane(neighbourPoints());

            fireEvent.mouseDown(tensionTarget(container), { button: 0, clientX: 40, clientY: 50 });
            fireEvent.mouseMove(window, { clientX: 40, clientY: 80 });
            fireEvent.mouseMove(window, { clientX: 40, clientY: 50 });
            fireEvent.mouseUp(window, { clientX: 40, clientY: 50 });

            expect(storedPoints()).toEqual(neighbourPoints());
            expect(undoCount()).toBe(0);
        });

        it('records nothing and restores every shape on Escape', () => {
            const container = renderLane(neighbourPoints());

            fireEvent.mouseDown(tensionTarget(container), { button: 0, clientX: 40, clientY: 50 });
            fireEvent.mouseMove(window, { clientX: 40, clientY: 80 });
            fireEvent.keyDown(window, { key: 'Escape' });

            expect(storedPoints()).toEqual(neighbourPoints());
            expect(undoCount()).toBe(0);
        });
    });

    describe('curve choice', () => {
        it('keeps a hand-set bend and undoes to the earlier curve', async () => {
            const points: AutomationPoint[] = [{ id: 'a', beat: 2, value: 0.5, curve: 's-curve', tension: -0.6 }];
            const container = renderLane(points);

            chooseCurve(container, 'Exponential');
            const chosen = [{ ...points[0], curve: 'exponential' }];
            expect(storedPoints()).toEqual(chosen);
            expect(undoCount()).toBe(1);

            await undoLast();
            expect(storedPoints()).toEqual(points);

            await redoLast();
            expect(storedPoints()).toEqual(chosen);
        });

        it('gives a point without a bend a tension of 0.5, and undo takes it away', async () => {
            const points: AutomationPoint[] = [{ id: 'a', beat: 2, value: 0.5, curve: 'linear', tension: 0 }];
            const container = renderLane(points);

            chooseCurve(container, 'Exponential');
            expect(storedPoints()).toEqual([{ ...points[0], curve: 'exponential', tension: 0.5 }]);

            await undoLast();
            expect(storedPoints()).toEqual(points);
        });

        it('restores each changed neighbour to its own curve and tension', async () => {
            const container = renderLane(neighbourPoints());

            chooseCurve(container, 'Stairs');
            expect(storedPoints().map((point) => [point.curve, point.tension])).toEqual([
                ['stairs', 0.2],
                ['stairs', -0.3],
                ['linear', 0],
            ]);

            await undoLast();
            expect(storedPoints()).toEqual(neighbourPoints());
        });

        it('records nothing when the point already has the chosen curve', () => {
            const points: AutomationPoint[] = [{ id: 'a', beat: 2, value: 0.5, curve: 'exponential', tension: 0.3 }];
            const container = renderLane(points);

            chooseCurve(container, 'Exponential');

            expect(storedPoints()).toEqual(points);
            expect(undoCount()).toBe(0);
        });

        it('leaves a point without a bend alone when its own curve is chosen', () => {
            const points: AutomationPoint[] = [{ id: 'a', beat: 2, value: 0.5, curve: 'linear', tension: 0 }];
            const container = renderLane(points);

            chooseCurve(container, 'Linear');

            expect(storedPoints()).toEqual(points);
            expect(undoCount()).toBe(0);
        });

        it.each([
            { name: 'a point without an id beside one with an id', secondId: 'b' },
            { name: 'two points without ids', secondId: undefined },
        ])('keeps each shape apart for $name on one beat and value', async ({ secondId }) => {
            const points: AutomationPoint[] = [
                { beat: 2, value: 0.5, curve: 's-curve', tension: -0.3 },
                { id: secondId, beat: 2, value: 0.5, curve: 'exponential', tension: 0.2 },
            ];
            const container = renderLane(points);
            const shapes = () => storedPoints().map((point) => [point.curve, point.tension]);

            chooseCurve(container, 'Stairs');
            expect(shapes()).toEqual([
                ['stairs', -0.3],
                ['stairs', 0.2],
            ]);

            await undoLast();
            expect(storedPoints()).toEqual(points);

            await redoLast();
            expect(shapes()).toEqual([
                ['stairs', -0.3],
                ['stairs', 0.2],
            ]);
        });
    });

    describe('selection of a dragged point', () => {
        it('follows the point, so Delete removes it where it landed', () => {
            const container = renderLane(movePoints());

            selectAndDrag(container);
            fireEvent.mouseUp(window, { clientX: 100, clientY: 50 });
            expect(screen.getByText('1 sel')).toBeInTheDocument();
            pressDelete();

            expect(storedPoints().map((point) => point.id)).toEqual(['stays']);
        });

        it('follows the point back when the move is undone', async () => {
            const container = renderLane(movePoints());
            selectAndDrag(container);
            fireEvent.mouseUp(window, { clientX: 100, clientY: 50 });

            await undoLast();
            pressDelete();

            expect(storedPoints().map((point) => point.id)).toEqual(['stays']);
        });

        it('follows the point forward again when the move is redone', async () => {
            const container = renderLane(movePoints());
            selectAndDrag(container);
            fireEvent.mouseUp(window, { clientX: 100, clientY: 50 });

            await undoLast();
            await redoLast();
            pressDelete();

            expect(storedPoints().map((point) => point.id)).toEqual(['stays']);
        });

        it('stays with the point when Escape cancels the drag', () => {
            const container = renderLane(movePoints());

            selectAndDrag(container);
            fireEvent.keyDown(window, { key: 'Escape' });
            pressDelete();

            expect(storedPoints().map((point) => point.id)).toEqual(['stays']);
        });

        it('leaves the point it was dropped onto unselected once the move is undone', async () => {
            const container = renderLane(movePoints());
            toggleSelection(container, 0);
            dropOntoSecondPoint(container);

            await undoLast();
            pressDelete();

            expect(storedPoints().map((point) => point.id)).toEqual(['stays']);
        });

        it('does not select an unselected point when its move onto a selected one is undone', async () => {
            const container = renderLane(movePoints());
            toggleSelection(container, 1);
            dropOntoSecondPoint(container);

            await undoLast();
            pressDelete();

            expect(storedPoints().map((point) => point.id)).toEqual(['moved']);
        });

        it('lists a destination that was already selected once, and keeps it through undo', async () => {
            const container = renderLane(movePoints());
            toggleSelection(container, 0);
            toggleSelection(container, 1);

            dropOntoSecondPoint(container);
            expect(screen.getByText('1 sel')).toBeInTheDocument();

            await undoLast();
            expect(screen.getByText('2 sel')).toBeInTheDocument();
        });

        it.each([
            { name: 'alone', selected: [0] },
            { name: 'onto an already selected beat', selected: [0, 1] },
        ])('stays cleared through undo of a move $name', async ({ selected }) => {
            const container = renderLane(movePoints());
            for (const index of selected) {
                toggleSelection(container, index);
            }
            dropOntoSecondPoint(container);
            fireEvent.keyDown(screen.getByRole('group', { name: 'Pan automation lane' }), { key: 'Escape' });

            await undoLast();
            pressDelete();

            expect(storedPoints().map((point) => point.id)).toEqual(['moved', 'stays']);
        });

        it.each([
            {
                name: 'selecting everything',
                reselect: () => {
                    const row = screen.getByRole('group', { name: 'Pan automation lane' });
                    fireEvent.keyDown(row, { key: 'a', metaKey: true });
                },
            },
            {
                name: 'clearing and picking the beat again',
                reselect: (container: HTMLElement) => {
                    const row = screen.getByRole('group', { name: 'Pan automation lane' });
                    fireEvent.keyDown(row, { key: 'Escape' });
                    toggleSelection(container, 0);
                },
            },
        ])('keeps the point that stayed selected after $name and undoing the drop', async ({ reselect }) => {
            const container = renderLane(movePoints());
            toggleSelection(container, 0);
            dropOntoSecondPoint(container);
            reselect(container);

            await undoLast();
            pressDelete();

            expect(storedPoints().map((point) => point.id)).toEqual(['moved']);
        });

        it.each([
            { name: 'back when the move is undone', redoes: false },
            { name: 'forward again when the move is redone', redoes: true },
        ])('takes a selection made after the move $name', async ({ redoes }) => {
            const container = renderLane(movePoints());
            dragFirstPoint(container, 100);
            fireEvent.mouseUp(window, { clientX: 100, clientY: 50 });
            toggleSelection(container, 0);

            await undoLast();
            if (redoes) {
                await redoLast();
            }
            pressDelete();

            expect(storedPoints().map((point) => point.id)).toEqual(['stays']);
        });

        it('returns to the first selection after two moves and two undos', async () => {
            const container = renderLane(movePoints());
            selectAndDrag(container);
            fireEvent.mouseUp(window, { clientX: 100, clientY: 50 });
            dragFirstPoint(container, 120);
            fireEvent.mouseUp(window, { clientX: 120, clientY: 50 });

            await undoLast();
            await undoLast();
            pressDelete();

            expect(storedPoints().map((point) => point.id)).toEqual(['stays']);
        });

        it('returns to the one beat when the move left the other half of a jump behind', async () => {
            const partner: AutomationPoint = { id: 'partner', beat: 2, value: 0.9, curve: 'linear', tension: 0 };
            const container = renderLane(movePoints().toSpliced(1, 0, partner));
            selectAndDrag(container);
            fireEvent.mouseUp(window, { clientX: 100, clientY: 50 });

            await undoLast();
            expect(screen.getByText('1 sel')).toBeInTheDocument();
            pressDelete();

            expect(storedPoints().map((point) => point.id)).toEqual(['stays']);
        });

        it('still returns to the dragged point after deleting an unselected point', async () => {
            const container = dropSelectedPointBesideThird();
            fireEvent.doubleClick(pointTarget(container, 2));
            await undoLast();

            await undoLast();
            pressDelete();

            expect(storedPoints().map((point) => point.id)).toEqual(['stays', 'third']);
        });

        it('still returns to the dragged point after a Shift-drag over empty lane', async () => {
            const container = dropSelectedPointBesideThird();
            const svg = curveSurface(container);
            fireEvent.mouseDown(svg, { button: 0, clientX: 300, clientY: 5, shiftKey: true });
            fireEvent.mouseMove(window, { clientX: 350, clientY: 15 });
            fireEvent.mouseUp(window, { clientX: 350, clientY: 15 });

            await undoLast();
            pressDelete();

            expect(storedPoints().map((point) => point.id)).toEqual(['stays', 'third']);
        });

        it('selects both beats again when a move away from a jump is redone', async () => {
            const partner: AutomationPoint = { id: 'partner', beat: 2, value: 0.9, curve: 'linear', tension: 0 };
            const container = renderLane(movePoints().toSpliced(1, 0, partner));
            selectAndDrag(container);
            fireEvent.mouseUp(window, { clientX: 100, clientY: 50 });

            await undoLast();
            await redoLast();

            expect(screen.getByText('2 sel')).toBeInTheDocument();
        });

        it('keeps the other half of a jump selected', () => {
            const partner: AutomationPoint = { id: 'partner', beat: 2, value: 0.9, curve: 'linear', tension: 0 };
            const container = renderLane(movePoints().toSpliced(1, 0, partner));

            selectAndDrag(container);
            fireEvent.mouseUp(window, { clientX: 100, clientY: 50 });
            expect(screen.getByText('2 sel')).toBeInTheDocument();
            pressDelete();

            expect(storedPoints().map((point) => point.id)).toEqual(['stays']);
        });
    });
});
