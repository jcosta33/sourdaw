import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { Switch } from '../switch';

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
            'daw-readout-well'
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
});
