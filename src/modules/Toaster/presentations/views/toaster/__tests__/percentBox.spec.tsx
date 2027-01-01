import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PercentBox } from '../percentBox';

const onStep = vi.fn<(value: number) => void>();
const onRelease = vi.fn();
const onType = vi.fn<(value: number) => void>();
const onCancel = vi.fn();

function box(value: number, disabled = false) {
    return (
        <PercentBox
            label="Amount"
            value={value}
            disabled={disabled}
            onStep={onStep}
            onRelease={onRelease}
            onType={onType}
            onCancel={onCancel}
        />
    );
}

function renderBox(value: number) {
    const view = render(box(value));
    return { view, input: screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Amount' }) };
}

function press(input: HTMLElement, pointerId = 1, clientY = 100): void {
    fireEvent.pointerDown(input, { button: 0, pointerId, clientY });
}

/** A browser reports the primary button, or a finger or pen in contact, as `buttons` 1. */
function moveTo(input: HTMLElement, clientY: number, pointerId = 1, buttons = 1): void {
    fireEvent.pointerMove(input, { pointerId, clientY, buttons });
}

function selection(input: HTMLInputElement): Array<number | null> {
    return [input.selectionStart, input.selectionEnd];
}

function type(input: HTMLElement, text: string): void {
    fireEvent.change(input, { target: { value: text } });
}

describe('PercentBox', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(() => {
        cleanup();
    });

    it.each([
        { key: 'ArrowUp', value: 1 },
        { key: 'PageUp', value: 1 },
        { key: 'End', value: 1 },
        { key: 'ArrowDown', value: 0 },
        { key: 'PageDown', value: 0 },
        { key: 'Home', value: 0 },
    ])('sends nothing for $key at the limit $value', ({ key, value }) => {
        const { input } = renderBox(value);

        expect(fireEvent.keyDown(input, { key })).toBe(false);

        expect(onStep).not.toHaveBeenCalled();
    });

    it.each([
        { key: 'PageUp', sent: 0.6 },
        { key: 'PageDown', sent: 0.4 },
        { key: 'Home', sent: 0 },
        { key: 'End', sent: 1 },
    ])('steps to $sent on $key from the middle', ({ key, sent }) => {
        const { input } = renderBox(0.5);

        fireEvent.keyDown(input, { key });
        fireEvent.keyUp(input, { key });

        expect(onStep.mock.calls).toEqual([[sent]]);
        expect(onRelease).toHaveBeenCalledOnce();
    });

    it('sends nothing when the shown percent is typed again', () => {
        const { input } = renderBox(0.333);

        type(input, '33');
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(onType).not.toHaveBeenCalled();
    });

    it('sends typed text when the box loses focus', () => {
        const { input } = renderBox(0.5);
        type(input, '25');

        fireEvent.blur(input);

        expect(onType.mock.calls).toEqual([[0.25]]);
    });

    it('reads a decimal comma as a decimal point', () => {
        const { input } = renderBox(0.5);

        type(input, '12,5');
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(onType.mock.calls).toEqual([[0.13]]);
    });

    it('sends each percent a drag reaches once, and the start again when it returns', () => {
        const { input } = renderBox(0.5);
        press(input);

        // Half a percent a pixel: 96 and 95 both round to 53.
        moveTo(input, 95);
        moveTo(input, 95);
        moveTo(input, 100);

        expect(onStep.mock.calls).toEqual([[0.53], [0.5]]);
    });

    it('sends nothing for a drag that stays at the limit', () => {
        const { input } = renderBox(1);
        press(input);

        moveTo(input, 60);

        expect(onStep).not.toHaveBeenCalled();
    });

    it('captures the pointer at the press, before it has moved', () => {
        const { input } = renderBox(0.5);
        const capture = vi.fn<(pointerId: number) => void>();
        input.setPointerCapture = capture;

        press(input, 7);

        expect(capture.mock.calls).toEqual([[7]]);
    });

    it('ends the drag and drops the preview when the capture is lost', () => {
        const { input } = renderBox(0.5);
        press(input);
        moveTo(input, 80);
        onStep.mockClear();

        fireEvent.lostPointerCapture(input, { pointerId: 1 });
        moveTo(input, 60);

        expect(onStep).not.toHaveBeenCalled();
        expect(onCancel).toHaveBeenCalledOnce();
    });

    it('releases once when the capture goes after the pointer', () => {
        const { input } = renderBox(0.5);
        press(input);
        moveTo(input, 80);

        fireEvent.pointerUp(input, { pointerId: 1 });
        fireEvent.lostPointerCapture(input, { pointerId: 1 });

        expect(onRelease).toHaveBeenCalledOnce();
        expect(onCancel).not.toHaveBeenCalled();
    });

    it('ends a drag and drops the preview when it is disabled', () => {
        const { view, input } = renderBox(0.5);
        press(input);
        moveTo(input, 80);

        view.rerender(box(0.5, true));
        expect(onCancel).toHaveBeenCalledOnce();
        view.rerender(box(0.5));
        onStep.mockClear();
        moveTo(input, 60);

        expect(onStep).not.toHaveBeenCalled();
    });

    it('releases a drag at the first move without the primary button, and follows it no further', () => {
        const { input } = renderBox(0.5);
        press(input);
        moveTo(input, 80);
        onStep.mockClear();

        // The right button is still down, so the browser has sent no pointerup.
        moveTo(input, 60, 1, 2);
        moveTo(input, 40, 1, 1);

        expect(onStep).not.toHaveBeenCalled();
        expect(onRelease).toHaveBeenCalledOnce();
        expect(onCancel).not.toHaveBeenCalled();
    });

    it('selects the whole text again after Enter, also when the value arrives later', () => {
        const { view, input } = renderBox(0.5);
        input.focus();
        type(input, '30');

        fireEvent.keyDown(input, { key: 'Enter' });
        expect(selection(input)).toEqual([0, 3]);
        view.rerender(box(1));

        expect(selection(input)).toEqual([0, 4]);
    });

    it('selects the whole text after a drag', () => {
        const { view, input } = renderBox(0.5);
        input.focus();
        press(input);
        moveTo(input, 80);
        view.rerender(box(0.6));
        input.setSelectionRange(3, 3);

        fireEvent.pointerUp(input, { pointerId: 1 });

        expect(selection(input)).toEqual([0, 3]);
    });

    it('selects the whole text on a click', () => {
        const { input } = renderBox(0.5);
        input.focus();
        input.setSelectionRange(3, 3);

        fireEvent.click(input);

        expect(selection(input)).toEqual([0, 3]);
    });

    it('leaves the caret where it is on a click while a number is being typed', () => {
        const { input } = renderBox(0.5);
        input.focus();
        type(input, '30');
        input.setSelectionRange(1, 1);

        fireEvent.click(input);

        expect(selection(input)).toEqual([1, 1]);
    });

    it('refuses a native drag of its selected text, which would cancel the pointer', () => {
        const { input } = renderBox(0.5);

        expect(fireEvent.dragStart(input)).toBe(false);
    });

    it('changes nothing for text with a percent sign inside it', () => {
        const { input } = renderBox(0.5);

        type(input, '50%30');
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(onType).not.toHaveBeenCalled();
    });

    it.each(['250', '250%'])('ends at 100 for %s', (text) => {
        const { input } = renderBox(0.5);

        type(input, text);
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(onType.mock.calls).toEqual([[1]]);
    });

    it('leaves a running drag to its own pointer when a second one presses', () => {
        const { input } = renderBox(0.5);
        press(input, 1, 100);
        moveTo(input, 80, 1);

        press(input, 2, 300);
        moveTo(input, 280, 2);
        moveTo(input, 60, 1);

        expect(onStep.mock.calls).toEqual([[0.6], [0.7]]);
    });
});
