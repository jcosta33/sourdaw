import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { Switch } from '../switch';

/** The switch, drawn, and the cap inside it. */
function drawn(checked: boolean): { track: HTMLElement; cap: Element | null } {
    render(<Switch checked={checked} onCheckedChange={vi.fn()} aria-label="Snap" />);
    const track = screen.getByRole('switch', { name: 'Snap' });
    return { track, cap: track.firstElementChild };
}

describe('Switch', () => {
    it.each([true, false])('is a switch that reads checked=%s', (checked) => {
        render(<Switch checked={checked} onCheckedChange={vi.fn()} aria-label="Snap" />);

        expect(screen.getByRole('switch', { name: 'Snap' })).toHaveAttribute('aria-checked', String(checked));
    });

    it.each([true, false])('reports the opposite value when clicked while checked=%s', (checked) => {
        const onCheckedChange = vi.fn();
        render(<Switch checked={checked} onCheckedChange={onCheckedChange} aria-label="Snap" />);

        fireEvent.click(screen.getByRole('switch', { name: 'Snap' }));

        expect(onCheckedChange).toHaveBeenCalledExactlyOnceWith(!checked);
    });

    it('reports nothing while disabled', () => {
        const onCheckedChange = vi.fn();
        render(<Switch checked={false} onCheckedChange={onCheckedChange} aria-label="Snap" disabled />);

        fireEvent.click(screen.getByRole('switch', { name: 'Snap' }));

        expect(onCheckedChange).not.toHaveBeenCalled();
    });

    it('keeps its look when a caller spreads an absent className', () => {
        render(<Switch checked={false} onCheckedChange={vi.fn()} aria-label="Snap" className={undefined} />);

        expect(screen.getByRole('switch', { name: 'Snap' })).toHaveClass(
            'relative',
            'h-5',
            'w-9',
            'rounded-full',
            'daw-recess',
            'bg-switch-floor'
        );
    });

    it('takes its accessible name from the label the caller points it at', () => {
        render(
            <>
                <span id="snap-label">Snap to grid</span>
                <Switch checked={false} onCheckedChange={vi.fn()} aria-labelledby="snap-label" />
            </>
        );

        expect(screen.getByRole('switch', { name: 'Snap to grid' })).toBeInstanceOf(HTMLButtonElement);
    });

    it('slides the cap off the bulb when on, and draws no bulb when off', () => {
        const on = drawn(true);

        expect(on.track).toHaveClass('before:daw-bulb', 'before:left-[7px]', 'before:top-2', 'before:size-1');
        expect(on.cap).toHaveClass('daw-cap', 'top-0.5', 'left-0.5', 'size-4', 'translate-x-4');
    });

    it('leaves the cap over the bulb when off', () => {
        const off = drawn(false);

        expect(off.track).not.toHaveClass('before:daw-bulb');
        expect(off.cap).toHaveClass('absolute', 'top-0.5', 'left-0.5');
        expect(off.cap?.getAttribute('class')).not.toMatch(/(?:^|\s)-?translate-/u);
    });

    it('jumps the cap to its place under reduced motion', () => {
        expect(drawn(false).cap).toHaveClass('transition-transform', 'motion-reduce:transition-none');
    });

    it('outlines the track and the cap in forced colours, with the line drawn as a fill', () => {
        const { track, cap } = drawn(true);

        expect(track).toHaveClass('forced-colors:after:border', 'forced-colors:after:border-[CanvasText]');
        expect(cap).toHaveClass(
            'forced-colors:bg-[Canvas]',
            'forced-colors:after:bg-[CanvasText]',
            'forced-colors:after:w-px'
        );
    });
});
