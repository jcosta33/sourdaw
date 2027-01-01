import { type ReactNode } from 'react';

import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { DisabledFeatureWrapper } from '../disabled-feature-wrapper';

/** Radix only mounts tooltip content when open; synthetic hover is unreliable in jsdom. Stub primitives so we assert wiring. */
vi.mock('#/components/ui/tooltip', () => ({
    TooltipProvider: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    Tooltip: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    TooltipTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    TooltipContent: ({ children }: { children: ReactNode }) => <div data-slot="tooltip-content">{children}</div>,
}));

describe('DisabledFeatureWrapper', () => {
    it('should render children directly when not disabled', () => {
        render(
            <DisabledFeatureWrapper disabled={false} reason="n/a">
                {(disabled) => (
                    <button type="button" disabled={disabled}>
                        Click me
                    </button>
                )}
            </DisabledFeatureWrapper>
        );
        expect(screen.getByRole('button', { name: 'Click me' })).not.toBeDisabled();
    });

    it('should wrap disabled children with the reason and without an opacity fade', () => {
        render(
            <DisabledFeatureWrapper disabled reason="Not on web">
                {(disabled) => (
                    <button type="button" disabled={disabled}>
                        Native only
                    </button>
                )}
            </DisabledFeatureWrapper>
        );
        const button = screen.getByRole('button', { name: 'Native only' });
        expect(button).toBeDisabled();
        const wrapper = button.closest('.cursor-not-allowed');
        expect(wrapper).not.toBeNull();
        expect(wrapper).toHaveClass('cursor-not-allowed');
        expect(wrapper).not.toHaveClass('opacity-50');
        expect(wrapper?.className ?? '').not.toMatch(/\bopacity-/u);
        expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveTextContent('Not on web');
    });

    it('preserves the wrapped control DOM node and toggles tooltip content when disabled changes', () => {
        const renderWrapper = (isDisabled: boolean) => (
            <DisabledFeatureWrapper disabled={isDisabled} reason="Arm the track to record">
                {(disabled) => (
                    <button type="button" disabled={disabled}>
                        Record
                    </button>
                )}
            </DisabledFeatureWrapper>
        );
        const view = render(renderWrapper(false));
        const before = screen.getByRole('button', { name: 'Record' });
        expect(before).toBeEnabled();
        expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();

        view.rerender(renderWrapper(true));
        const whileDisabled = screen.getByRole('button', { name: 'Record' });
        expect(whileDisabled).toBe(before);
        expect(whileDisabled).toBeDisabled();
        expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveTextContent('Arm the track to record');

        view.rerender(renderWrapper(false));
        const after = screen.getByRole('button', { name: 'Record' });
        expect(after).toBe(before);
        expect(after).toBeEnabled();
        expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
    });
});
