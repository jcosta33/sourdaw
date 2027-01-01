import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ClipCompactField } from '../ClipCompactField';

describe('ClipCompactField', () => {
    it('renders read-only mode with label and displayValue without slider role', () => {
        render(<ClipCompactField label="Start" displayValue="17.1.000" readOnly />);

        expect(screen.getByText('Start')).toBeInTheDocument();
        expect(screen.getByLabelText('Start')).toHaveTextContent('17.1.000');
        expect(screen.queryByRole('slider')).not.toBeInTheDocument();
    });

    it('renders interactive slider with ARIA attributes', () => {
        render(
            <ClipCompactField
                label="Fade in"
                ariaLabel="Fade in duration"
                displayValue="1 beat"
                value={1}
                min={0}
                max={4}
                step={0.25}
                onCommit={vi.fn()}
            />
        );

        const slider = screen.getByRole('slider', { name: 'Fade in duration' });
        expect(slider).toHaveAttribute('aria-valuenow', '1');
        expect(slider).toHaveAttribute('aria-valuemin', '0');
        expect(slider).toHaveAttribute('aria-valuemax', '4');
        expect(slider).toHaveAttribute('aria-valuetext', '1 beat');
        expect(slider).toHaveTextContent('1 beat');
    });

    it('steps value on Arrow, Shift+Arrow, Home, and End keys', () => {
        const onCommit = vi.fn();
        render(
            <ClipCompactField
                label="Fade in"
                ariaLabel="Fade in duration"
                displayValue="1 beat"
                value={1}
                min={0}
                max={4}
                step={0.25}
                onCommit={onCommit}
            />
        );

        const slider = screen.getByRole('slider', { name: 'Fade in duration' });
        fireEvent.keyDown(slider, { key: 'ArrowRight' });
        fireEvent.keyDown(slider, { key: 'ArrowLeft' });
        fireEvent.keyDown(slider, { key: 'ArrowUp', shiftKey: true });
        fireEvent.keyDown(slider, { key: 'ArrowDown', shiftKey: true });
        fireEvent.keyDown(slider, { key: 'Home' });
        fireEvent.keyDown(slider, { key: 'End' });

        expect(onCommit.mock.calls).toEqual([[1.25], [0.75], [2], [0], [0], [4]]);
    });

    it('does not commit when stepping past min or max bounds', () => {
        const onCommit = vi.fn();
        const { rerender } = render(
            <ClipCompactField
                label="Trim end"
                ariaLabel="Trim clip end"
                displayValue="0.5 beats"
                value={0.5}
                min={0.5}
                max={4}
                step={0.25}
                onCommit={onCommit}
            />
        );

        const slider = screen.getByRole('slider', { name: 'Trim clip end' });
        fireEvent.keyDown(slider, { key: 'ArrowLeft' });
        expect(onCommit).not.toHaveBeenCalled();

        rerender(
            <ClipCompactField
                label="Trim start"
                ariaLabel="Trim clip start"
                displayValue="4 beats"
                value={4}
                min={0}
                max={4}
                step={0.25}
                onCommit={onCommit}
            />
        );

        fireEvent.keyDown(screen.getByRole('slider', { name: 'Trim clip start' }), { key: 'ArrowRight' });
        expect(onCommit).not.toHaveBeenCalled();
    });

    it('stops propagation of Delete and Backspace keys so clips are not deleted', () => {
        const parentKeyDown = vi.fn();
        render(
            <div role="presentation" onKeyDown={parentKeyDown}>
                <ClipCompactField
                    label="Fade in"
                    ariaLabel="Fade in duration"
                    displayValue="1 beat"
                    value={1}
                    min={0}
                    max={4}
                    step={0.25}
                    onCommit={vi.fn()}
                />
            </div>
        );

        const slider = screen.getByRole('slider', { name: 'Fade in duration' });
        fireEvent.keyDown(slider, { key: 'Delete' });
        fireEvent.keyDown(slider, { key: 'Backspace' });
        expect(parentKeyDown).not.toHaveBeenCalled();
    });

    it('opens inline input on Enter or double-click, commits clamped numeric value, and restores focus', () => {
        const onCommit = vi.fn();
        render(
            <ClipCompactField
                label="Fade in"
                ariaLabel="Fade in duration"
                displayValue="1 beat"
                value={1}
                min={0}
                max={4}
                step={0.25}
                onCommit={onCommit}
            />
        );

        const slider = screen.getByRole('slider', { name: 'Fade in duration' });
        slider.focus();
        fireEvent.keyDown(slider, { key: 'Enter' });

        const input = screen.getByRole('textbox', { name: 'Fade in duration' });
        expect(input).toHaveValue('1');
        fireEvent.change(input, { target: { value: '2.5' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(onCommit).toHaveBeenCalledExactlyOnceWith(2.5);
        expect(screen.getByRole('slider', { name: 'Fade in duration' })).toHaveFocus();

        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Fade in duration' }));
        const input2 = screen.getByRole('textbox', { name: 'Fade in duration' });
        fireEvent.change(input2, { target: { value: '99' } });
        fireEvent.keyDown(input2, { key: 'Escape' });

        expect(onCommit).toHaveBeenCalledTimes(1);
        expect(screen.getByRole('slider', { name: 'Fade in duration' })).toHaveFocus();
    });

    it('commits on blur and ignores invalid or unchanged typed input', () => {
        const onCommit = vi.fn();
        render(
            <ClipCompactField
                label="Fade out"
                ariaLabel="Fade out duration"
                displayValue="1 beat"
                value={1}
                min={0}
                max={4}
                step={0.25}
                onCommit={onCommit}
            />
        );

        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Fade out duration' }));
        const input = screen.getByRole('textbox', { name: 'Fade out duration' });
        fireEvent.change(input, { target: { value: 'abc' } });
        fireEvent.blur(input);
        expect(onCommit).not.toHaveBeenCalled();

        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Fade out duration' }));
        const input2 = screen.getByRole('textbox', { name: 'Fade out duration' });
        fireEvent.change(input2, { target: { value: '3.25' } });
        fireEvent.blur(input2);
        expect(onCommit).toHaveBeenCalledExactlyOnceWith(3.25);
    });

    it('previews during horizontal pointer drag, commits on release, and cancels on pointerCancel', () => {
        const onPreview = vi.fn();
        const onPreviewCancel = vi.fn();
        const onCommit = vi.fn();
        render(
            <ClipCompactField
                label="Fade in"
                ariaLabel="Fade in duration"
                displayValue="1 beat"
                value={1}
                min={0}
                max={4}
                step={0.25}
                onPreview={onPreview}
                onPreviewCancel={onPreviewCancel}
                onCommit={onCommit}
            />
        );

        const slider = screen.getByRole('slider', { name: 'Fade in duration' });
        fireEvent.pointerDown(slider, { button: 0, pointerId: 1, clientX: 100 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientX: 101 });
        expect(onPreview).not.toHaveBeenCalled();

        fireEvent.pointerMove(slider, { pointerId: 1, clientX: 112 });
        expect(onPreview).toHaveBeenCalledWith(1.5);
        expect(onCommit).not.toHaveBeenCalled();

        fireEvent.pointerUp(slider, { pointerId: 1, clientX: 112 });
        expect(onCommit).toHaveBeenCalledExactlyOnceWith(1.5);

        fireEvent.pointerDown(slider, { button: 0, pointerId: 2, clientX: 100 });
        fireEvent.pointerMove(slider, { pointerId: 2, clientX: 118 });
        fireEvent.pointerCancel(slider, { pointerId: 2 });
        expect(onPreviewCancel).toHaveBeenCalledTimes(1);
        expect(onCommit).toHaveBeenCalledTimes(1);
    });

    it('snaps Shift+Arrow coarse steps to fine step grid from fractional values', () => {
        const onCommit = vi.fn();
        render(
            <ClipCompactField
                label="Trim start"
                ariaLabel="Trim clip start"
                displayValue="0.5 beats"
                value={0.5}
                min={0}
                max={4}
                step={0.25}
                coarseStep={1}
                onCommit={onCommit}
            />
        );

        const slider = screen.getByRole('slider', { name: 'Trim clip start' });
        fireEvent.keyDown(slider, { key: 'ArrowRight', shiftKey: true });
        expect(onCommit).toHaveBeenCalledExactlyOnceWith(1.5);
    });

    it('uses formatInput and parseInput for inline typed entry while clamping to bounds', () => {
        const onCommit = vi.fn();
        render(
            <ClipCompactField
                label="Trim start"
                ariaLabel="Trim clip start"
                displayValue="2 beats"
                value={12}
                min={10}
                max={18}
                step={0.25}
                formatInput={(beat) => String(beat - 10)}
                parseInput={(text) => {
                    const parsed = Number.parseFloat(text);
                    return Number.isFinite(parsed) ? 10 + parsed : null;
                }}
                onCommit={onCommit}
            />
        );

        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Trim clip start' }));
        const input = screen.getByRole('textbox', { name: 'Trim clip start' });
        expect(input).toHaveValue('2');

        fireEvent.change(input, { target: { value: '5' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(onCommit).toHaveBeenCalledExactlyOnceWith(15);
    });
});
