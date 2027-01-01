import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { DevicePresetSlot } from '../DevicePresetSlot';

// The shared setup stubs the tooltip out; these cases observe the real one.
vi.unmock('#/components/ui/tooltip');

const REASON = 'Presets are locked while the device is matching.';
const KEY_NAMES = ['Previous preset', 'Next preset'] as const;

function renderSlot(reason: string | undefined) {
    const onPrevious = vi.fn();
    const onNext = vi.fn();
    const slot = (current: string | undefined) => (
        <DevicePresetSlot
            name="Drum Bus"
            onPrevious={onPrevious}
            onNext={onNext}
            previousLabel="Previous preset"
            nextLabel="Next preset"
            stepDisabledReason={current}
        />
    );
    const view = render(slot(reason), { wrapper: TooltipProvider });

    return { onPrevious, onNext, rerender: (next: string | undefined) => view.rerender(slot(next)) };
}

const key = (name: string): HTMLElement => screen.getByRole('button', { name });

describe('DevicePresetSlot with a reason its keys cannot step', () => {
    it.each(KEY_NAMES)('keeps %s focusable, announced as disabled and described by the reason', (name) => {
        renderSlot(REASON);

        key(name).focus();

        expect(key(name)).toHaveFocus();
        expect(key(name)).not.toBeDisabled();
        expect(key(name)).toHaveAttribute('aria-disabled', 'true');
        expect(key(name)).toHaveAccessibleDescription(REASON);
    });

    it.each(KEY_NAMES)('shows the reason when %s takes the keyboard focus', async (name) => {
        renderSlot(REASON);

        fireEvent.focus(key(name));

        expect(await screen.findByRole('tooltip')).toHaveTextContent(REASON);
    });

    // A browser turns Enter, again for each repeat while held, and the release of Space into a click on a
    // native button. jsdom does not, so the case sends both the key events and those clicks.
    it.each(KEY_NAMES)('does nothing with %s on a click, Enter or Space, held or not', (name) => {
        const { onPrevious, onNext } = renderSlot(REASON);
        const element = key(name);

        expect(element.tagName).toBe('BUTTON');
        for (const repeat of [false, true, true]) {
            fireEvent.keyDown(element, { key: 'Enter', repeat });
            fireEvent.click(element);
            fireEvent.keyDown(element, { key: ' ', repeat });
        }
        fireEvent.keyUp(element, { key: ' ' });
        fireEvent.click(element);

        expect(onPrevious).not.toHaveBeenCalled();
        expect(onNext).not.toHaveBeenCalled();
    });

    it.each(KEY_NAMES)('draws %s like a disabled key, with its focus ring unfaded', (name) => {
        renderSlot(REASON);

        expect(key(name)).toHaveClass('text-label-unavailable', 'cursor-default', 'forced-colors:text-[GrayText]');
        expect(key(name)).not.toHaveClass('cursor-pointer');
        expect(key(name)).not.toHaveClass('hover:text-text-primary');
        expect(key(name)).not.toHaveClass('opacity-50');
        expect(key(name).querySelector('svg')).not.toHaveClass('opacity-50');
    });

    it.each(KEY_NAMES)('keeps %s and its focus as the reason comes and goes', (name) => {
        const { rerender } = renderSlot(undefined);
        const element = key(name);
        element.focus();

        rerender(REASON);
        expect(key(name)).toBe(element);
        expect(element).toHaveFocus();
        expect(element).toHaveAccessibleDescription(REASON);

        rerender(undefined);
        expect(key(name)).toBe(element);
        expect(element).toHaveFocus();
        expect(element).not.toHaveAttribute('aria-disabled');
        expect(element).not.toHaveAttribute('aria-describedby');
    });

    it('steps both ways and looks live without a reason', () => {
        const { onPrevious, onNext } = renderSlot(undefined);

        for (const name of KEY_NAMES) {
            expect(key(name)).toHaveClass('cursor-pointer', 'hover:text-text-primary');
            expect(key(name)).not.toHaveAttribute('aria-disabled');
            expect(key(name).querySelector('svg')).not.toHaveClass('opacity-50');
            fireEvent.click(key(name));
        }

        expect(onPrevious).toHaveBeenCalledOnce();
        expect(onNext).toHaveBeenCalledOnce();
    });

    it('cannot be given a reason and be disabled as well', () => {
        const props = { name: 'Drum Bus', previousLabel: 'Previous preset', nextLabel: 'Next preset' };

        render(
            // @ts-expect-error disabled takes the keys out of the tab order, which a reason must not do
            <DevicePresetSlot {...props} onPrevious={vi.fn()} onNext={vi.fn()} disabled stepDisabledReason={REASON} />,
            { wrapper: TooltipProvider }
        );

        expect(screen.getAllByRole('button')).toHaveLength(2);
    });
});
