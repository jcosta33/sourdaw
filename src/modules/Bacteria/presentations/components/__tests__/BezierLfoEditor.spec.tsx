import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { BezierLfoEditor, DEFAULT_POINTS } from '../BezierLfoEditor';

/** The screen that takes the pointer, given a size. Its points are plotted 5px inside it. */
function mockScreen(width: number, height: number): HTMLElement {
    const element = screen
        .getByRole('img', { name: 'Drawn LFO shape' })
        .closest<HTMLElement>('[data-slot="shape-screen"]');
    if (!element) {
        throw new TypeError('expected the drawing to stand on a screen');
    }
    element.getBoundingClientRect = () => new DOMRect(0, 0, width, height);
    return element;
}

const testPoints = [
    { pos: { x: 0, y: 0.5 }, cp1: { x: 0, y: 0.5 }, cp2: { x: 0.2, y: 0.5 } },
    { pos: { x: 1, y: 0.5 }, cp1: { x: 0.8, y: 0.5 }, cp2: { x: 1, y: 0.5 } },
];

describe('BezierLfoEditor', () => {
    it('draws its shape under a heading', () => {
        render(<BezierLfoEditor points={[]} onPointsChange={vi.fn()} />);

        expect(screen.getByRole('group', { name: 'Drawn LFO' })).toContainElement(
            screen.getByRole('img', { name: 'Drawn LFO shape' })
        );
    });

    it('keeps every default control-handle x within the reachable [0,1] range', () => {
        for (const point of DEFAULT_POINTS) {
            for (const handle of [point.cp1, point.cp2, point.pos]) {
                expect(handle.x).toBeGreaterThanOrEqual(0);
                expect(handle.x).toBeLessThanOrEqual(1);
            }
        }
    });

    it('clears the active drag on pointercancel so later moves are ignored', () => {
        const onPointsChange = vi.fn();
        render(<BezierLfoEditor points={testPoints} onPointsChange={onPointsChange} />);
        const surface = mockScreen(110, 110);

        fireEvent.pointerDown(surface, { clientX: 5, clientY: 55, pointerId: 1 });
        fireEvent.pointerCancel(surface, { pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 55, clientY: 15, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onPointsChange).not.toHaveBeenCalled();
    });
});

describe('BezierLfoEditor — drag interaction', () => {
    it('commits points via onPointsChange when a drag completes', () => {
        const onPointsChange = vi.fn();
        render(<BezierLfoEditor points={testPoints} onPointsChange={onPointsChange} />);
        const surface = mockScreen(110, 110);

        // First point at (0, 0.5) → screen (5, 55). Drag to (55, 30).
        fireEvent.pointerDown(surface, { clientX: 5, clientY: 55, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 55, clientY: 30, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onPointsChange).toHaveBeenCalledTimes(1);
        expect(onPointsChange.mock.calls[0]?.[0][0].pos).toEqual({ x: 0.5, y: 0.75 });
        const anchor = surface.querySelector('circle[r="4"]');
        expect(anchor).toHaveAttribute('cx', '50%');
        expect(anchor).toHaveAttribute('cy', '25%');
    });

    it('commits the same values from a screen of another size', () => {
        const onPointsChange = vi.fn();
        render(<BezierLfoEditor points={testPoints} onPointsChange={onPointsChange} />);
        const surface = mockScreen(610, 260);

        // 7px from the first point still grabs it.
        fireEvent.pointerDown(surface, { clientX: 12, clientY: 130, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 305, clientY: 67.5, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onPointsChange.mock.calls[0]?.[0][0].pos).toEqual({ x: 0.5, y: 0.75 });
    });

    it('stands a point at the edge of its range inside the screen, where a press takes it', () => {
        const onPointsChange = vi.fn();
        render(<BezierLfoEditor points={testPoints} onPointsChange={onPointsChange} />);
        const surface = mockScreen(110, 110);
        const anchor = surface.querySelector('circle[r="4"]');

        // Drag the first point well past the top right corner.
        fireEvent.pointerDown(surface, { clientX: 5, clientY: 55, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 500, clientY: -500, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });
        expect(onPointsChange.mock.calls[0]?.[0][0].pos).toEqual({ x: 1, y: 1 });

        // It stands at the plot's corner, 5px inside the screen. Press there and drag past the other corner.
        expect(surface.querySelector<HTMLElement>('[data-slot="point-plot"]')?.style.inset).toBe('5px');
        expect(anchor).toHaveAttribute('cx', '100%');
        expect(anchor).toHaveAttribute('cy', '0%');
        fireEvent.pointerDown(surface, { clientX: 105, clientY: 5, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: -500, clientY: 500, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onPointsChange.mock.calls[1]?.[0][0].pos).toEqual({ x: 0, y: 0 });
        expect(anchor).toHaveAttribute('cx', '0%');
        expect(anchor).toHaveAttribute('cy', '100%');
    });

    it.each([
        [0, 100],
        [10, 110],
    ])('commits no NaN from a screen %i wide and %i high', (width, height) => {
        const onPointsChange = vi.fn();
        render(<BezierLfoEditor points={testPoints} onPointsChange={onPointsChange} />);
        const surface = mockScreen(110, 110);
        fireEvent.pointerDown(surface, { clientX: 5, clientY: 55, pointerId: 1 });

        mockScreen(width, height);
        fireEvent.pointerMove(surface, { clientX: 5, clientY: 55, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onPointsChange).toHaveBeenCalledWith(testPoints);
    });

    it('does not commit when pointer up without a preceding drag', () => {
        const onPointsChange = vi.fn();
        render(<BezierLfoEditor points={testPoints} onPointsChange={onPointsChange} />);
        const surface = mockScreen(110, 110);

        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onPointsChange).not.toHaveBeenCalled();
    });
});
