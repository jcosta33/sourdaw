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

/** The screen that takes the pointer, given a size. */
function mockScreen(width: number, height: number): HTMLElement {
    const element = screen.getByRole('img', { name: 'Drive transfer curve' }).parentElement;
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
        const surface = mockScreen(100, 100);

        fireEvent.pointerDown(surface, { clientX: 25, clientY: 75, pointerId: 1 });
        fireEvent.pointerCancel(surface, { pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 50, clientY: 50, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onSegmentsChange).not.toHaveBeenCalled();
    });
});

describe('WaveshaperEditor — drag interaction', () => {
    it('commits segments via onSegmentsChange when a drag completes', () => {
        const onSegmentsChange = vi.fn();
        render(<WaveshaperEditor segments={defaultSegments} onSegmentsChange={onSegmentsChange} />);
        const surface = mockScreen(100, 100);

        // p1 at (-0.5, -0.5) → screen (25, 75). Drag it to the center (50, 50).
        fireEvent.pointerDown(surface, { clientX: 25, clientY: 75, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 50, clientY: 50, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onSegmentsChange).toHaveBeenCalledTimes(1);
        expect(onSegmentsChange.mock.calls[0]?.[0][0].p1).toEqual({ x: 0, y: 0 });
    });

    it('commits the same values from a screen of another size', () => {
        const onSegmentsChange = vi.fn();
        render(<WaveshaperEditor segments={defaultSegments} onSegmentsChange={onSegmentsChange} />);
        const surface = mockScreen(600, 250);

        // p1 sits at a quarter of the width and three quarters of the height; 9px away still grabs it.
        fireEvent.pointerDown(surface, { clientX: 159, clientY: 187.5, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 300, clientY: 125, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onSegmentsChange.mock.calls[0]?.[0][0].p1).toEqual({ x: 0, y: 0 });
    });

    it('commits no NaN from a screen that covers no area', () => {
        const onSegmentsChange = vi.fn();
        render(<WaveshaperEditor segments={defaultSegments} onSegmentsChange={onSegmentsChange} />);
        const surface = mockScreen(100, 100);
        fireEvent.pointerDown(surface, { clientX: 25, clientY: 75, pointerId: 1 });

        mockScreen(0, 0);
        fireEvent.pointerMove(surface, { clientX: 0, clientY: 0, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onSegmentsChange).toHaveBeenCalledWith(defaultSegments);
    });

    it('keeps a handle dragged past a corner within reach', () => {
        const onSegmentsChange = vi.fn();
        render(<WaveshaperEditor segments={defaultSegments} onSegmentsChange={onSegmentsChange} />);
        const surface = mockScreen(100, 100);

        // Drag p1 well past the bottom left corner.
        fireEvent.pointerDown(surface, { clientX: 25, clientY: 75, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: -60, clientY: 160, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        // Press at that corner and drag it back to the center.
        fireEvent.pointerDown(surface, { clientX: 0, clientY: 100, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 50, clientY: 50, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onSegmentsChange).toHaveBeenCalledTimes(2);
        expect(onSegmentsChange.mock.calls[0]?.[0][0].p1).toEqual({ x: -1, y: -1 });
        expect(onSegmentsChange.mock.calls[1]?.[0][0].p1).toEqual({ x: 0, y: 0 });
        expect(onSegmentsChange.mock.calls[1]?.[0][0].p2).toEqual({ x: 0.5, y: 0.5 });
    });

    it('does not drag with a button other than the primary one', () => {
        const onSegmentsChange = vi.fn();
        render(<WaveshaperEditor segments={defaultSegments} onSegmentsChange={onSegmentsChange} />);
        const surface = mockScreen(100, 100);
        const curve = surface.querySelector('[data-slot="shape-curve"]');
        const before = curve?.getAttribute('d');

        fireEvent.pointerDown(surface, { button: 2, clientX: 25, clientY: 75, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 50, clientY: 50, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(curve?.getAttribute('d')).toBe(before);
        expect(onSegmentsChange).not.toHaveBeenCalled();
    });

    it('does not commit when pointer up without a preceding drag', () => {
        const onSegmentsChange = vi.fn();
        render(<WaveshaperEditor segments={defaultSegments} onSegmentsChange={onSegmentsChange} />);
        const surface = mockScreen(100, 100);

        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onSegmentsChange).not.toHaveBeenCalled();
    });
});
