import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { AuditionOutputControl } from '../AuditionOutputControl';

function openMenu(name: string): void {
    fireEvent.keyDown(screen.getByRole('button', { name }), { key: 'Enter' });
}

describe('AuditionOutputControl', () => {
    it('presents the supplied selection and reports the selected pair', () => {
        const onChange = vi.fn();
        render(<AuditionOutputControl output="main" availability="available" onChange={onChange} />);
        openMenu('Audition output, Main 1/2');
        expect(screen.getByRole('menuitemradio', { name: 'Main 1/2' })).toBeChecked();

        fireEvent.click(screen.getByRole('menuitemradio', { name: 'Cue 3/4' }));

        expect(onChange).toHaveBeenCalledExactlyOnceWith('cue');
    });

    it('keeps unavailable Cue selected with its native reason in the item', () => {
        const onChange = vi.fn();
        render(<AuditionOutputControl output="cue" availability="native" onChange={onChange} />);
        openMenu('Audition output, Cue 3/4');
        const cue = screen.getByRole('menuitemradio', { name: /Cue 3\/4.*native playback owns the output/ });

        expect(cue).toBeChecked();
        expect(cue).toHaveAttribute('aria-disabled', 'true');
    });

    it('keeps the highlight off the unavailable Cue item only', () => {
        const { rerender } = render(<AuditionOutputControl output="main" availability="stereo" onChange={vi.fn()} />);
        openMenu('Audition output, Main 1/2');
        const cue = (): HTMLElement => screen.getByRole('menuitemradio', { name: /Cue 3\/4/ });

        expect(cue()).toHaveClass('aria-disabled:focus:bg-transparent');
        expect(screen.getByRole('menuitemradio', { name: 'Main 1/2' })).not.toHaveClass(
            'aria-disabled:focus:bg-transparent'
        );

        rerender(<AuditionOutputControl output="main" availability="available" onChange={vi.fn()} />);

        expect(cue()).not.toHaveClass('aria-disabled:focus:bg-transparent');
    });

    it('keeps the chosen Cue readable in the list while it cannot be used', () => {
        render(<AuditionOutputControl output="cue" availability="stereo" onChange={vi.fn()} />);
        openMenu('Audition output, Cue 3/4');
        const item = screen.getByRole('menuitemradio', { name: /Cue 3\/4/ });

        const name = within(item).getByText('Cue 3/4');

        expect(name).toHaveClass('text-text-secondary');
        expect(name).not.toHaveClass('text-label-unavailable');
        expect(item).not.toHaveClass('text-text-secondary');
    });

    it('keeps the chosen output readable on the trigger while it cannot be used', () => {
        render(<AuditionOutputControl output="cue" availability="stereo" onChange={vi.fn()} />);

        const value = screen.getByText('Cue 3/4');

        expect(value).toHaveClass('text-text-secondary');
        expect(value).not.toHaveClass('text-label-unavailable');
    });
});
