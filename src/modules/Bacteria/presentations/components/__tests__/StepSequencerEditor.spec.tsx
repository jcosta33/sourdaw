import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { StepSequencerEditor } from '../StepSequencerEditor';

/** The screen that takes the pointer, given a size. */
function mockScreen(width: number, height: number): HTMLElement {
    const element = screen.getByRole('img', { name: 'Step values' }).parentElement;
    if (!element) {
        throw new TypeError('expected the drawing to stand on a screen');
    }
    element.getBoundingClientRect = () => new DOMRect(0, 0, width, height);
    return element;
}

describe('StepSequencerEditor', () => {
    it('draws one bar a step under a heading', () => {
        render(
            <StepSequencerEditor steps={Array.from({ length: 8 }, () => 0.5)} numSteps={8} onStepsChange={vi.fn()} />
        );

        const group = screen.getByRole('group', { name: 'Step pattern' });
        expect(group.querySelectorAll('[data-slot="step-bar"]')).toHaveLength(8);
    });

    // Regression: the buffer is sized to numSteps and the local state re-syncs when
    // the controlled initialSteps prop changes. Previously the init-once useState
    // never re-synced, so after the parent swapped in a new pattern an edit would
    // commit the STALE baseline for every untouched step.
    it('re-syncs internal state when the controlled steps prop changes', () => {
        const onStepsChange = vi.fn();
        const { rerender } = render(
            <StepSequencerEditor
                steps={Array.from({ length: 8 }, () => 0.1)}
                numSteps={8}
                onStepsChange={onStepsChange}
            />
        );

        // Parent swaps in a new pattern (all 0.9) with the same step count.
        rerender(
            <StepSequencerEditor
                steps={Array.from({ length: 8 }, () => 0.9)}
                numSteps={8}
                onStepsChange={onStepsChange}
            />
        );
        const surface = mockScreen(200, 48);

        // Edit only step 0; commit on pointerUp.
        fireEvent.pointerDown(surface, { clientX: 1, clientY: 0, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        const committed = onStepsChange.mock.calls.at(-1)![0] as number[];
        // Untouched steps must reflect the NEW baseline (0.9), not the stale 0.1.
        expect(committed[7]).toBeCloseTo(0.9, 5);
        expect(committed[3]).toBeCloseTo(0.9, 5);
    });

    it('replaces the draft when the input changes along with the count', () => {
        const { rerender } = render(
            <StepSequencerEditor steps={Array.from({ length: 8 }, () => 0.5)} numSteps={8} onStepsChange={vi.fn()} />
        );
        const surface = mockScreen(400, 100);

        rerender(<StepSequencerEditor steps={[]} numSteps={1} onStepsChange={vi.fn()} />);
        expect(screen.getByText('1 step')).toBeInTheDocument();
        expect(surface.querySelector('[data-slot="step-bar"]')).toHaveAttribute('height', '0');
    });

    it('keeps drawn steps through resizing and fills regrown slots with zero', () => {
        const onStepsChange = vi.fn();
        const { rerender } = render(<StepSequencerEditor steps={[]} numSteps={4} onStepsChange={onStepsChange} />);
        const surface = mockScreen(400, 100);
        const draw = (x: number, y: number): void => {
            fireEvent.pointerDown(surface, { clientX: x, clientY: y, pointerId: 1 });
            fireEvent.pointerUp(surface, { pointerId: 1 });
        };
        const barBounds = () =>
            Array.from(surface.querySelectorAll('[data-slot="step-bar"]'), (bar) => [
                bar.getAttribute('y'),
                bar.getAttribute('height'),
            ]);

        draw(50, 25);
        draw(150, 75);
        draw(350, 0);
        expect(onStepsChange).toHaveBeenLastCalledWith([0.5, -0.5, 0, 1]);

        rerender(<StepSequencerEditor steps={[]} numSteps={2} onStepsChange={onStepsChange} />);
        expect(barBounds()).toEqual([
            ['25', '25'],
            ['50', '25'],
        ]);

        rerender(<StepSequencerEditor steps={[]} numSteps={4} onStepsChange={onStepsChange} />);
        expect(barBounds()).toEqual([
            ['25', '25'],
            ['50', '25'],
            ['50', '0'],
            ['50', '0'],
        ]);

        draw(250, 25);
        expect(onStepsChange).toHaveBeenLastCalledWith([0.5, -0.5, 0.5, 0]);
    });

    it('zero-fills a newly visible slot even if the input has a value there', () => {
        const steps = [0.5, -0.5, 0.75];
        const onStepsChange = vi.fn();
        const { rerender } = render(<StepSequencerEditor steps={steps} numSteps={2} onStepsChange={onStepsChange} />);
        const surface = mockScreen(400, 100);

        rerender(<StepSequencerEditor steps={steps} numSteps={3} onStepsChange={onStepsChange} />);
        const bars = surface.querySelectorAll('[data-slot="step-bar"]');
        expect(Array.from(bars, (bar) => bar.getAttribute('height'))).toEqual(['25', '25', '0']);
    });

    // Regression: an in-progress edit must survive a parent re-render that passes a
    // fresh-but-content-equal `steps` literal. The live mount passes `steps={[]}` —
    // a new array identity every render — so a re-sync keyed on array identity would
    // re-fire on the re-render and clobber the half-drawn edit.
    it('does not clobber an in-progress edit when the parent re-renders with a new but content-equal steps array', () => {
        const onStepsChange = vi.fn();
        const { rerender } = render(<StepSequencerEditor steps={[]} numSteps={8} onStepsChange={onStepsChange} />);
        const surface = mockScreen(200, 48);

        // Begin drawing and edit step 0 near the top (value ≈ +1), without committing.
        fireEvent.pointerDown(surface, { clientX: 1, clientY: 0, pointerId: 1 });

        // Parent re-renders with a BRAND-NEW empty literal (same content as before).
        rerender(<StepSequencerEditor steps={[]} numSteps={8} onStepsChange={onStepsChange} />);

        // Commit the gesture.
        fireEvent.pointerUp(surface, { pointerId: 1 });

        const committed = onStepsChange.mock.calls.at(-1)![0] as number[];
        // The edited step must retain the drawn value, not be reset to the baseline 0.
        expect(committed[0]).toBeCloseTo(1, 5);
    });

    // Regression: a cancelled gesture clears the drawing flag so a later stray move
    // does not keep painting steps.
    it('clears the drawing state on pointercancel', () => {
        const onStepsChange = vi.fn();
        render(<StepSequencerEditor steps={[]} numSteps={8} onStepsChange={onStepsChange} />);
        const surface = mockScreen(200, 48);

        fireEvent.pointerDown(surface, { clientX: 10, clientY: 10, pointerId: 1 });
        fireEvent.pointerCancel(surface, { pointerId: 1 });
        // Move after cancel must not commit on the following up.
        fireEvent.pointerMove(surface, { clientX: 100, clientY: 40, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        // pointerUp only commits while drawing; cancel cleared it.
        expect(onStepsChange).not.toHaveBeenCalled();
    });

    it('does not draw with a button other than the primary one', () => {
        const onStepsChange = vi.fn();
        render(<StepSequencerEditor steps={[]} numSteps={8} onStepsChange={onStepsChange} />);
        const surface = mockScreen(200, 48);
        const barHeights = (): (string | null)[] =>
            Array.from(surface.querySelectorAll('[data-slot="step-bar"]'), (bar) => bar.getAttribute('height'));
        const before = barHeights();

        fireEvent.pointerDown(surface, { button: 2, clientX: 10, clientY: 0, pointerId: 1 });
        fireEvent.pointerMove(surface, { clientX: 100, clientY: 40, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(barHeights()).toEqual(before);
        expect(onStepsChange).not.toHaveBeenCalled();
    });

    it('commits the same value for the same place on a screen of another size', () => {
        const onStepsChange = vi.fn();
        render(<StepSequencerEditor steps={[]} numSteps={8} onStepsChange={onStepsChange} />);
        const surface = mockScreen(600, 250);

        // The middle of the fourth of eight steps, a quarter of the way down.
        fireEvent.pointerDown(surface, { clientX: 262.5, clientY: 62.5, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onStepsChange).toHaveBeenCalledWith([0, 0, 0, 0.5, 0, 0, 0, 0]);
    });

    it('commits no NaN from a screen that covers no area', () => {
        const onStepsChange = vi.fn();
        render(<StepSequencerEditor steps={[]} numSteps={8} onStepsChange={onStepsChange} />);
        const surface = mockScreen(0, 0);

        fireEvent.pointerDown(surface, { clientX: 0, clientY: 0, pointerId: 1 });
        fireEvent.pointerUp(surface, { pointerId: 1 });

        expect(onStepsChange).toHaveBeenCalledWith(Array.from({ length: 8 }, () => 0));
    });
});
