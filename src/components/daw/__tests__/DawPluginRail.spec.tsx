import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DawPluginRail } from '../DawPluginRail';

describe('DawPluginRail', () => {
    it('renders a scrollable aside contract by default and preserves child order', () => {
        render(
            <DawPluginRail data-testid="plugin-rail">
                <span>first</span>
                <span>second</span>
            </DawPluginRail>
        );

        const rail = screen.getByTestId('plugin-rail');

        expect(rail.tagName).toBe('ASIDE');
        expect(rail).toHaveClass('flex', 'min-h-0', 'flex-col', 'gap-3', 'overflow-y-auto', 'pr-1');
        expect(Array.from(rail.children, (child) => child.textContent)).toEqual(['first', 'second']);
    });

    it('renders as a non-scrolling div when requested', () => {
        render(
            <DawPluginRail data-testid="plugin-rail" as="div" scrollable={false}>
                rail
            </DawPluginRail>
        );

        const rail = screen.getByTestId('plugin-rail');

        expect(rail.tagName).toBe('DIV');
        expect(rail).toHaveClass('flex', 'min-h-0', 'flex-col', 'gap-3');
        expect(rail).not.toHaveClass('overflow-y-auto');
        expect(rail).not.toHaveClass('pr-1');
    });

    it('forwards native props and events', () => {
        const handleClick = vi.fn();

        render(
            <DawPluginRail
                data-testid="plugin-rail"
                data-state="active"
                aria-label="Plugin controls"
                onClick={handleClick}
            >
                rail
            </DawPluginRail>
        );

        const rail = screen.getByRole('complementary', { name: 'Plugin controls' });

        expect(rail).toHaveAttribute('data-state', 'active');

        fireEvent.click(rail);
        expect(handleClick).toHaveBeenCalledOnce();
    });
});
