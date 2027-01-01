import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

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

    const keys = { onPrevious: vi.fn(), onNext: vi.fn(), previousLabel: 'Previous', nextLabel: 'Next' };

    it('is 214px wide unless a width is named', () => {
        render(<DevicePresetSlot name="Drum Bus" {...keys} />);

        expect(screen.getByText('Drum Bus').parentElement).toHaveAttribute(
            'class',
            `daw-recess flex h-7 w-[214px] shrink-0 items-center rounded-sm px-0.5 ${FORCED_EDGE_CLASS_NAME}`
        );
    });

    it('is 128px wide when compact, with the same keys and height', () => {
        render(<DevicePresetSlot name="Pattern A1" width="compact" {...keys} />);
        const slot = screen.getByText('Pattern A1').parentElement;

        expect(slot).toHaveAttribute(
            'class',
            `daw-recess flex h-7 w-[128px] shrink-0 items-center rounded-sm px-0.5 ${FORCED_EDGE_CLASS_NAME}`
        );
        expect(slot).not.toHaveAttribute('width');
        expect(screen.getByRole('button', { name: 'Previous' })).toHaveClass('h-6', 'w-[26px]');
        expect(screen.getByRole('button', { name: 'Next' })).toHaveClass('h-6', 'w-[26px]');
    });

    it('cuts a long name short when compact and keeps it whole in the title', () => {
        render(<DevicePresetSlot name="Breakbeat with ghost notes" width="compact" {...keys} />);
        const name = screen.getByText('Breakbeat with ghost notes');

        expect(name).toHaveAttribute('title', 'Breakbeat with ghost notes');
        expect(name).toHaveClass('truncate', 'min-w-0', 'flex-1', 'text-[12.5px]');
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
