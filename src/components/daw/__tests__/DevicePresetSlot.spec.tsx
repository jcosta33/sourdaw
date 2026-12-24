import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DevicePresetSlot } from '../DevicePresetSlot';

function renderSlot(disabled?: boolean) {
    const onPrevious = vi.fn();
    const onNext = vi.fn();
    render(
        <DevicePresetSlot
            name="Drum Bus"
            onPrevious={onPrevious}
            onNext={onNext}
            previousLabel="Previous preset"
            nextLabel="Next preset"
            disabled={disabled}
        />
    );
    return {
        onPrevious,
        onNext,
        previous: screen.getByRole('button', { name: 'Previous preset' }),
        next: screen.getByRole('button', { name: 'Next preset' }),
    };
}

describe('DevicePresetSlot', () => {
    it('shows the preset name, with the full text on hover', () => {
        renderSlot();

        expect(screen.getByText('Drum Bus')).toHaveAttribute('title', 'Drum Bus');
    });

    it('announces a new preset name from the same polite live region', () => {
        const keys = { onPrevious: vi.fn(), onNext: vi.fn(), previousLabel: 'Previous', nextLabel: 'Next' };
        const { rerender } = render(<DevicePresetSlot name="Drum Bus" {...keys} />);
        const region = screen.getByText('Drum Bus');

        rerender(<DevicePresetSlot name="Vocal Glue" {...keys} />);

        expect(screen.getByText('Vocal Glue')).toBe(region);
        expect(region).toHaveAttribute('aria-live', 'polite');
    });

    it('steps each way with its own key', () => {
        const { onPrevious, onNext, previous, next } = renderSlot();

        fireEvent.click(previous);
        expect([onPrevious.mock.calls.length, onNext.mock.calls.length]).toEqual([1, 0]);
        fireEvent.click(next);
        expect([onPrevious.mock.calls.length, onNext.mock.calls.length]).toEqual([1, 1]);
    });

    it('refuses both keys while disabled', () => {
        const { onPrevious, onNext, previous, next } = renderSlot(true);

        fireEvent.click(previous);
        fireEvent.click(next);

        expect(previous).toBeDisabled();
        expect(next).toBeDisabled();
        expect(onPrevious).not.toHaveBeenCalled();
        expect(onNext).not.toHaveBeenCalled();
    });
});
