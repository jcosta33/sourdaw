import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { BezierLfoEditor, DEFAULT_POINTS } from '../BezierLfoEditor';

/** The screen that takes the pointer, given a size. */
function mockScreen(width: number, height: number): HTMLElement {
    const element = screen.getByRole('img', { name: 'Drawn LFO shape' }).parentElement;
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
        const surface = mockScreen(100, 100);

        fireEvent.pointerDown(surface, { clientX: 0, clientY: 50, pointerId: 1 });
        fireEvent.pointerCancel(surface, { pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 50, clientY: 10, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onPointsChange).not.toHaveBeenCalled();
    });
});

describe('BezierLfoEditor — drag interaction', () => {
    it('commits points via onPointsChange when a drag completes', () => {
        const onPointsChange = vi.fn();
        render(<BezierLfoEditor points={testPoints} onPointsChange={onPointsChange} />);
        const surface = mockScreen(100, 100);

        // First point at (0, 0.5) → screen (0, 50). Drag to (50, 25).
        fireEvent.pointerDown(surface, { clientX: 0, clientY: 50, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 50, clientY: 25, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onPointsChange).toHaveBeenCalledTimes(1);
        expect(onPointsChange.mock.calls[0]?.[0][0].pos).toEqual({ x: 0.5, y: 0.75 });
    });

    it('commits the same values from a screen of another size', () => {
        const onPointsChange = vi.fn();
        render(<BezierLfoEditor points={testPoints} onPointsChange={onPointsChange} />);
        const surface = mockScreen(600, 250);

        // 7px from the first point still grabs it.
        fireEvent.pointerDown(surface, { clientX: 7, clientY: 125, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 300, clientY: 62.5, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onPointsChange.mock.calls[0]?.[0][0].pos).toEqual({ x: 0.5, y: 0.75 });
    });

    it('commits no NaN from a screen that covers no area', () => {
        const onPointsChange = vi.fn();
        render(<BezierLfoEditor points={testPoints} onPointsChange={onPointsChange} />);
        const surface = mockScreen(100, 100);
        fireEvent.pointerDown(surface, { clientX: 0, clientY: 50, pointerId: 1 });

        mockScreen(0, 100);
        fireEvent.pointerMove(surface, { clientX: 0, clientY: 50, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onPointsChange).toHaveBeenCalledWith(testPoints);
    });

    it('does not commit when pointer up without a preceding drag', () => {
        const onPointsChange = vi.fn();
        render(<BezierLfoEditor points={testPoints} onPointsChange={onPointsChange} />);
        const surface = mockScreen(100, 100);

        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onPointsChange).not.toHaveBeenCalled();
    });
});
