import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { RotaryKnob } from '../RotaryKnob';

const knob = (): HTMLElement => screen.getByRole('slider', { name: 'Drive' });

/** The dial: the element whose background is the value arc. */
const well = (): HTMLElement => {
    const dial = knob().querySelector<HTMLElement>('[style*="conic-gradient"]');
    if (dial === null) {
        throw new Error('The knob has no dial');
    }
    return dial;
};

function renderKnob(state: { dimmed?: boolean; disabled?: boolean }) {
    const onChange = vi.fn();
    render(<RotaryKnob aria-label="Drive" value={50} step={1} defaultValue={20} onChange={onChange} {...state} />);
    // jsdom has no pointer capture.
    Object.assign(knob(), { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });

    return onChange;
}

function drag(): void {
    fireEvent.pointerDown(knob(), { button: 0, pointerId: 1, clientY: 100 });
    fireEvent.pointerMove(knob(), { pointerId: 1, clientY: 70 });
    fireEvent.pointerUp(knob(), { pointerId: 1 });
}

describe('RotaryKnob dimmed', () => {
    it('fades only its dial, keeps the resize cursor and is not announced as disabled', () => {
        renderKnob({ dimmed: true });

        expect(well()).toHaveClass('opacity-45');
        expect(knob()).not.toHaveClass('opacity-45');
        expect(knob()).toHaveClass('cursor-ns-resize');
        expect(knob()).not.toHaveClass('cursor-not-allowed');
        expect(knob()).not.toHaveAttribute('aria-disabled');
        expect(knob()).toHaveAttribute('tabindex', '0');
    });

    it('leaves its own label outside everything it fades', () => {
        render(<RotaryKnob label="Gain" value={50} onChange={vi.fn()} dimmed />);

        expect(screen.getByText('Gain').closest('.opacity-45')).toBeNull();
    });

    it('follows a drag and commits the value it was dragged to', () => {
        const onChange = renderKnob({ dimmed: true });

        drag();

        expect(onChange.mock.calls).toEqual([
            [70, true],
            [70, false],
        ]);
    });

    it('steps with the arrow keys', () => {
        const onChange = renderKnob({ dimmed: true });

        fireEvent.keyDown(knob(), { key: 'ArrowUp' });
        fireEvent.keyUp(knob(), { key: 'ArrowUp' });
        expect(onChange).toHaveBeenLastCalledWith(51, false);
        fireEvent.keyDown(knob(), { key: 'ArrowDown' });
        fireEvent.keyUp(knob(), { key: 'ArrowDown' });
        expect(onChange).toHaveBeenLastCalledWith(50, false);
    });

    it('resets to its default on a double click', () => {
        const onChange = renderKnob({ dimmed: true });

        fireEvent.doubleClick(knob());

        expect(onChange.mock.calls).toEqual([[20, false]]);
    });

    it('refuses drag, keys, double click and Alt-click when it is told both', () => {
        const onChange = renderKnob({ dimmed: true, disabled: true });

        drag();
        for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']) {
            fireEvent.keyDown(knob(), { key });
        }
        fireEvent.doubleClick(knob());
        fireEvent.pointerDown(knob(), { button: 0, pointerId: 1, altKey: true });

        expect(knob()).toHaveClass('cursor-not-allowed');
        expect(knob()).not.toHaveClass('cursor-ns-resize');
        expect(knob()).toHaveAttribute('aria-disabled', 'true');
        expect(onChange).not.toHaveBeenCalled();
    });

    it('fades only its dial when it is told both', () => {
        renderKnob({ dimmed: true, disabled: true });

        expect(well()).toHaveClass('opacity-45');
        expect(knob()).not.toHaveClass('opacity-45');
    });

    it('leaves its own label outside everything it fades when it is told both', () => {
        render(<RotaryKnob label="Gain" value={50} onChange={vi.fn()} dimmed disabled />);

        expect(screen.getByText('Gain').closest('.opacity-45')).toBeNull();
    });

    it('fades its root and not its dial as well when it is only disabled', () => {
        renderKnob({ disabled: true });

        expect(knob()).toHaveClass('opacity-45', 'cursor-not-allowed');
        expect(well()).not.toHaveClass('opacity-45');
    });

    it('drops a drag in progress when a dimmed knob becomes disabled', () => {
        const onChange = vi.fn();
        const view = render(<RotaryKnob aria-label="Drive" value={50} onChange={onChange} dimmed />);
        Object.assign(knob(), { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
        fireEvent.pointerDown(knob(), { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(knob(), { pointerId: 1, clientY: 70 });

        view.rerender(<RotaryKnob aria-label="Drive" value={50} onChange={onChange} dimmed disabled />);
        fireEvent.pointerUp(knob(), { pointerId: 1 });

        expect(onChange.mock.calls).toEqual([[70, true]]);
    });

    it('stays at full strength when it is told neither', () => {
        renderKnob({});

        expect(knob()).not.toHaveClass('opacity-45');
        expect(well()).not.toHaveClass('opacity-45');
    });
});
