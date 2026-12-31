import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { WaveshaperEditor } from '../WaveshaperEditor';

const defaultSegments = [
    {
        p0: { x: -1, y: -1 },
        p1: { x: -0.5, y: -0.5 },
        p2: { x: 0.5, y: 0.5 },
        p3: { x: 1, y: 1 },
    },
];

/** The screen that takes the pointer, given a size. Its points are plotted 5px inside it. */
function mockScreen(width: number, height: number): HTMLElement {
    const element = screen
        .getByRole('img', { name: 'Drive transfer curve' })
        .closest<HTMLElement>('[data-slot="shape-screen"]');
    if (!element) {
        throw new TypeError('expected the drawing to stand on a screen');
    }
    element.getBoundingClientRect = () => new DOMRect(0, 0, width, height);
    return element;
}

describe('WaveshaperEditor', () => {
    it('draws its curve under a heading', () => {
        render(<WaveshaperEditor segments={[]} onSegmentsChange={vi.fn()} />);

        expect(screen.getByRole('group', { name: 'Drive curve' })).toContainElement(
            screen.getByRole('img', { name: 'Drive transfer curve' })
        );
    });

    it('clears the active drag on pointercancel', () => {
        const onSegmentsChange = vi.fn();
        render(<WaveshaperEditor segments={defaultSegments} onSegmentsChange={onSegmentsChange} />);
        const surface = mockScreen(110, 110);

        fireEvent.pointerDown(surface, { clientX: 30, clientY: 80, pointerId: 1 });
        fireEvent.pointerCancel(surface, { pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 55, clientY: 55, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onSegmentsChange).not.toHaveBeenCalled();
    });
});

describe('WaveshaperEditor — drag interaction', () => {
    it('commits segments via onSegmentsChange when a drag completes', () => {
        const onSegmentsChange = vi.fn();
        render(<WaveshaperEditor segments={defaultSegments} onSegmentsChange={onSegmentsChange} />);
        const surface = mockScreen(110, 110);

        // p1 at (-0.5, -0.5) → screen (30, 80). Drag it to the center (55, 55).
        fireEvent.pointerDown(surface, { clientX: 30, clientY: 80, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 55, clientY: 55, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onSegmentsChange).toHaveBeenCalledTimes(1);
        expect(onSegmentsChange.mock.calls[0]?.[0][0].p1).toEqual({ x: 0, y: 0 });
        const point = surface.querySelector('circle[r="4"]');
        expect(point).toHaveAttribute('cx', '50%');
        expect(point).toHaveAttribute('cy', '50%');
    });

    it('commits the same values from a screen of another size', () => {
        const onSegmentsChange = vi.fn();
        render(<WaveshaperEditor segments={defaultSegments} onSegmentsChange={onSegmentsChange} />);
        const surface = mockScreen(610, 260);

        // p1 sits at a quarter of the plot's width and three quarters of its height; 9px away still grabs it.
        fireEvent.pointerDown(surface, { clientX: 164, clientY: 192.5, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 305, clientY: 130, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onSegmentsChange.mock.calls[0]?.[0][0].p1).toEqual({ x: 0, y: 0 });
    });

    it.each([
        [0, 0],
        [10, 10],
    ])('commits no NaN from a screen %i wide and %i high', (width, height) => {
        const onSegmentsChange = vi.fn();
        render(<WaveshaperEditor segments={defaultSegments} onSegmentsChange={onSegmentsChange} />);
        const surface = mockScreen(110, 110);
        fireEvent.pointerDown(surface, { clientX: 30, clientY: 80, pointerId: 1 });

        mockScreen(width, height);
        fireEvent.pointerMove(surface, { clientX: 5, clientY: 5, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onSegmentsChange).toHaveBeenCalledWith(defaultSegments);
    });

    it('keeps a handle dragged past a corner within reach', () => {
        const onSegmentsChange = vi.fn();
        render(<WaveshaperEditor segments={defaultSegments} onSegmentsChange={onSegmentsChange} />);
        const surface = mockScreen(110, 110);

        // Drag p1 well past the bottom left corner.
        fireEvent.pointerDown(surface, { clientX: 30, clientY: 80, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: -55, clientY: 165, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        // Press at the plot's corner, 5px inside the screen, and drag it back to the center.
        expect(surface.querySelector<HTMLElement>('[data-slot="point-plot"]')?.style.inset).toBe('5px');
        expect(surface.querySelector('circle[r="4"]')).toHaveAttribute('cx', '0%');
        expect(surface.querySelector('circle[r="4"]')).toHaveAttribute('cy', '100%');
        fireEvent.pointerDown(surface, { clientX: 5, clientY: 105, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 55, clientY: 55, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onSegmentsChange).toHaveBeenCalledTimes(2);
        expect(onSegmentsChange.mock.calls[0]?.[0][0].p1).toEqual({ x: -1, y: -1 });
        expect(onSegmentsChange.mock.calls[1]?.[0][0].p1).toEqual({ x: 0, y: 0 });
        expect(onSegmentsChange.mock.calls[1]?.[0][0].p2).toEqual({ x: 0.5, y: 0.5 });
    });

    it('gives exactly the limit for a drag past the top right corner', () => {
        const onSegmentsChange = vi.fn();
        render(<WaveshaperEditor segments={defaultSegments} onSegmentsChange={onSegmentsChange} />);
        const surface = mockScreen(110, 110);

        fireEvent.pointerDown(surface, { clientX: 30, clientY: 80, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 500, clientY: -500, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onSegmentsChange.mock.calls[0]?.[0][0].p1).toEqual({ x: 1, y: 1 });
    });

    it('does not drag with a button other than the primary one', () => {
        const onSegmentsChange = vi.fn();
        render(<WaveshaperEditor segments={defaultSegments} onSegmentsChange={onSegmentsChange} />);
        const surface = mockScreen(110, 110);
        const curve = surface.querySelector('[data-slot="shape-curve"]');
        const before = curve?.getAttribute('d');

        fireEvent.pointerDown(surface, { button: 2, clientX: 30, clientY: 80, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 55, clientY: 55, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(curve?.getAttribute('d')).toBe(before);
        expect(onSegmentsChange).not.toHaveBeenCalled();
    });

    it('does not commit when pointer up without a preceding drag', () => {
        const onSegmentsChange = vi.fn();
        render(<WaveshaperEditor segments={defaultSegments} onSegmentsChange={onSegmentsChange} />);
        const surface = mockScreen(110, 110);

        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onSegmentsChange).not.toHaveBeenCalled();
    });
});
