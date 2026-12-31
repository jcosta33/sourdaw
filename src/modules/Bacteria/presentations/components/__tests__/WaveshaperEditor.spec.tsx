import { type ReactElement, useState } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { WaveshaperEditor } from '../WaveshaperEditor';

// On a 110 by 110 screen the first handle stands at (30, 80), the second at (80, 30) and the centre at (55, 55).
const GIVEN = { x1: -0.5, y1: -0.5, x2: 0.5, y2: 0.5 };
const GIVEN_PATH = 'M0 100C25 75 75 25 100 0';
const DRAGGED_PATH = 'M0 100C50 50 75 25 100 0';
const DRAGGED = { x1: 0, y1: 0, x2: 0.5, y2: 0.5 };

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

function shownPath(): string | null | undefined {
    return mockScreen(110, 110).querySelector('[data-slot="shape-curve"]')?.getAttribute('d');
}

/** An owner that gives the editor back what it last released. */
function OwnedEditor({ onCurveChange }: { onCurveChange: (curve: typeof GIVEN) => void }): ReactElement {
    const [curve, setCurve] = useState(GIVEN);
    return (
        <WaveshaperEditor
            curve={curve}
            onCurveChange={(next) => {
                setCurve(next);
                onCurveChange(next);
            }}
        />
    );
}

describe('WaveshaperEditor', () => {
    it('draws its curve under a heading', () => {
        render(<WaveshaperEditor curve={GIVEN} onCurveChange={vi.fn()} />);

        expect(screen.getByRole('group', { name: 'Drive curve' })).toContainElement(
            screen.getByRole('img', { name: 'Drive transfer curve' })
        );
    });

    it('says whose curve it is at the end of its heading', () => {
        render(<WaveshaperEditor curve={GIVEN} detail="Band 2" onCurveChange={vi.fn()} />);

        expect(screen.getByRole('group', { name: 'Drive curve' })).toHaveTextContent('Band 2');
    });

    it('shows the curve it is given, and a changed one at once', () => {
        const { rerender } = render(<WaveshaperEditor curve={GIVEN} onCurveChange={vi.fn()} />);
        expect(shownPath()).toBe(GIVEN_PATH);

        rerender(<WaveshaperEditor curve={{ x1: 0, y1: 1, x2: 1, y2: -1 }} onCurveChange={vi.fn()} />);

        expect(shownPath()).toBe('M0 100C50 0 100 100 100 0');
    });
});

describe('WaveshaperEditor — drag interaction', () => {
    it('sends one change, on release, with the dragged values', () => {
        const onCurveChange = vi.fn();
        render(<WaveshaperEditor curve={GIVEN} onCurveChange={onCurveChange} />);
        const surface = mockScreen(110, 110);

        fireEvent.pointerDown(surface, { clientX: 30, clientY: 80, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 40, clientY: 70, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 55, clientY: 55, pointerId: 1 });
        expect(shownPath()).toBe(DRAGGED_PATH);
        expect(onCurveChange).not.toHaveBeenCalled();
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onCurveChange).toHaveBeenCalledExactlyOnceWith(DRAGGED);
        // The owner here never takes the change, so the given curve is what shows again.
        expect(shownPath()).toBe(GIVEN_PATH);
    });

    it('drags the second handle without touching the first', () => {
        const onCurveChange = vi.fn();
        render(<WaveshaperEditor curve={GIVEN} onCurveChange={onCurveChange} />);
        const surface = mockScreen(110, 110);

        fireEvent.pointerDown(surface, { clientX: 80, clientY: 30, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 55, clientY: 55, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onCurveChange).toHaveBeenCalledExactlyOnceWith({ x1: -0.5, y1: -0.5, x2: 0, y2: 0 });
    });

    it.each([
        { handles: 'close together to the nearer one', x2: 0.1, pressX: 58, expected: { x1: 0, y1: 0, x2: 0, y2: 1 } },
        { handles: 'on top of each other to the first', x2: 0, pressX: 55, expected: { x1: 0, y1: 1, x2: 0, y2: 0 } },
    ])('gives a press on two handles $handles', ({ x2, pressX, expected }) => {
        const onCurveChange = vi.fn();
        render(<WaveshaperEditor curve={{ x1: 0, y1: 0, x2, y2: 0 }} onCurveChange={onCurveChange} />);
        const surface = mockScreen(110, 110);

        fireEvent.pointerDown(surface, { clientX: pressX, clientY: 55, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 55, clientY: 5, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onCurveChange).toHaveBeenCalledExactlyOnceWith(expected);
    });

    it('sends nothing for a press without movement', () => {
        const onCurveChange = vi.fn();
        render(<WaveshaperEditor curve={GIVEN} onCurveChange={onCurveChange} />);
        const surface = mockScreen(110, 110);

        // Off the handle's centre, so that a jump to the pointer would show.
        fireEvent.pointerDown(surface, { clientX: 33, clientY: 80, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 33, clientY: 80, pointerId: 1 });
        expect(shownPath()).toBe(GIVEN_PATH);
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onCurveChange).not.toHaveBeenCalled();
        expect(shownPath()).toBe(GIVEN_PATH);
    });

    it.each([
        ['a cancelled pointer', fireEvent.pointerCancel],
        ['a lost pointer capture', fireEvent.lostPointerCapture],
    ])('sends nothing and shows the given curve again after %s', (_, end) => {
        const onCurveChange = vi.fn();
        render(<WaveshaperEditor curve={GIVEN} onCurveChange={onCurveChange} />);
        const surface = mockScreen(110, 110);
        fireEvent.pointerDown(surface, { clientX: 30, clientY: 80, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 55, clientY: 55, pointerId: 1 });
        expect(shownPath()).toBe(DRAGGED_PATH);

        end(surface, { pointerId: 1 });
        expect(shownPath()).toBe(GIVEN_PATH);
        fireEvent.pointerMove(surface, { clientX: 5, clientY: 5, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onCurveChange).not.toHaveBeenCalled();
        expect(shownPath()).toBe(GIVEN_PATH);
    });

    it('keeps the released change when the capture is lost afterwards', () => {
        const onCurveChange = vi.fn();
        render(<OwnedEditor onCurveChange={onCurveChange} />);
        const surface = mockScreen(110, 110);

        fireEvent.pointerDown(surface, { clientX: 30, clientY: 80, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 55, clientY: 55, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });
        fireEvent.lostPointerCapture(surface, { pointerId: 1 });

        expect(onCurveChange).toHaveBeenCalledExactlyOnceWith(DRAGGED);
        expect(shownPath()).toBe(DRAGGED_PATH);
    });

    it('takes no notice of another pointer while one drags', () => {
        const onCurveChange = vi.fn();
        render(<WaveshaperEditor curve={GIVEN} onCurveChange={onCurveChange} />);
        const surface = mockScreen(110, 110);
        fireEvent.pointerDown(surface, { clientX: 30, clientY: 80, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 55, clientY: 55, pointerId: 1 });

        // A second press, on the other handle, starts no drag of its own.
        fireEvent.pointerDown(surface, { clientX: 80, clientY: 30, pointerId: 2 });
        fireEvent.pointerMove(surface, { clientX: 5, clientY: 105, pointerId: 2 });
        fireEvent.pointerCancel(surface, { pointerId: 2 });
        fireEvent.lostPointerCapture(surface, { pointerId: 2 });
        fireEvent.pointerUp(surface, { pointerId: 2 });
        expect(shownPath()).toBe(DRAGGED_PATH);
        expect(onCurveChange).not.toHaveBeenCalled();
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onCurveChange).toHaveBeenCalledExactlyOnceWith(DRAGGED);
    });

    it('keeps the draft through a new render with the same values', () => {
        const onCurveChange = vi.fn();
        const { rerender } = render(<WaveshaperEditor curve={GIVEN} onCurveChange={onCurveChange} />);
        const surface = mockScreen(110, 110);
        fireEvent.pointerDown(surface, { clientX: 30, clientY: 80, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 55, clientY: 55, pointerId: 1 });

        rerender(<WaveshaperEditor curve={{ ...GIVEN }} onCurveChange={onCurveChange} />);

        expect(shownPath()).toBe(DRAGGED_PATH);
        fireEvent.pointerUp(surface, { pointerId: 1 });
        expect(onCurveChange).toHaveBeenCalledExactlyOnceWith(DRAGGED);
    });

    it('gives the same values from a screen of another size', () => {
        const onCurveChange = vi.fn();
        render(<WaveshaperEditor curve={GIVEN} onCurveChange={onCurveChange} />);
        const surface = mockScreen(610, 260);

        // The first handle sits a quarter across the plot and three quarters down it; 9px away still grabs it.
        fireEvent.pointerDown(surface, { clientX: 164, clientY: 192.5, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 305, clientY: 130, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onCurveChange).toHaveBeenCalledExactlyOnceWith(DRAGGED);
    });

    it.each([
        [0, 0],
        [10, 10],
    ])('sends nothing for a move on a screen %i wide and %i high', (width, height) => {
        const onCurveChange = vi.fn();
        render(<WaveshaperEditor curve={GIVEN} onCurveChange={onCurveChange} />);
        const surface = mockScreen(110, 110);
        fireEvent.pointerDown(surface, { clientX: 30, clientY: 80, pointerId: 1 });

        mockScreen(width, height);
        fireEvent.pointerMove(surface, { clientX: 5, clientY: 5, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onCurveChange).not.toHaveBeenCalled();
    });

    it('keeps a handle dragged past a corner within reach', () => {
        const onCurveChange = vi.fn();
        render(<OwnedEditor onCurveChange={onCurveChange} />);
        const surface = mockScreen(110, 110);

        // Drag the first handle well past the bottom left corner.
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

        expect(onCurveChange).toHaveBeenCalledTimes(2);
        expect(onCurveChange).toHaveBeenNthCalledWith(1, { x1: -1, y1: -1, x2: 0.5, y2: 0.5 });
        expect(onCurveChange).toHaveBeenNthCalledWith(2, DRAGGED);
    });

    it('gives exactly the limit for a drag past the top right corner', () => {
        const onCurveChange = vi.fn();
        render(<WaveshaperEditor curve={GIVEN} onCurveChange={onCurveChange} />);
        const surface = mockScreen(110, 110);

        fireEvent.pointerDown(surface, { clientX: 30, clientY: 80, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 500, clientY: -500, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onCurveChange).toHaveBeenCalledExactlyOnceWith({ x1: 1, y1: 1, x2: 0.5, y2: 0.5 });
    });

    it('does not drag with a button other than the primary one', () => {
        const onCurveChange = vi.fn();
        render(<WaveshaperEditor curve={GIVEN} onCurveChange={onCurveChange} />);
        const surface = mockScreen(110, 110);

        fireEvent.pointerDown(surface, { button: 2, clientX: 30, clientY: 80, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 55, clientY: 55, pointerId: 1 });
        expect(shownPath()).toBe(GIVEN_PATH);
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onCurveChange).not.toHaveBeenCalled();
    });

    it('sends nothing for a pointer up without a preceding drag', () => {
        const onCurveChange = vi.fn();
        render(<WaveshaperEditor curve={GIVEN} onCurveChange={onCurveChange} />);
        const surface = mockScreen(110, 110);

        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onCurveChange).not.toHaveBeenCalled();
    });
});
