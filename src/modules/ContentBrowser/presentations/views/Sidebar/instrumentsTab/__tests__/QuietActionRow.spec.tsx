import { act, fireEvent, render, screen } from '@testing-library/react';
import { Save } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { QuietActionRow } from '../QuietActionRow';

// The shared setup stubs the tooltip out; these cases observe the real one.
vi.unmock('#/components/ui/tooltip');

const renderAction = (onClick = vi.fn()) => {
    render(
        <TooltipProvider delayDuration={0}>
            <QuietActionRow
                icon={Save}
                label="Save as Preset"
                description={'Save "Track 1" as preset'}
                accessibleName={'Save as Preset: "Track 1"'}
                onClick={onClick}
            />
        </TooltipProvider>
    );
    return screen.getByRole('button');
};

describe('QuietActionRow', () => {
    it('is the list row, with a 16px glyph and a quieter name', () => {
        const action = renderAction();

        expect(action).toHaveClass('h-8', 'gap-3', 'pl-3', 'rounded-[4px]', 'text-text-secondary');
        expect(action).toHaveClass('hover:bg-[var(--color-browser-row-hover)]');
        expect(action.querySelector('svg')).toHaveClass('size-4');
        expect(screen.getByText('Save as Preset').parentElement).toBe(action);
    });

    it('keeps its accessible name and description, with no native title', () => {
        const action = renderAction();

        expect(action).toHaveAccessibleName('Save as Preset: "Track 1"');
        expect(action).toHaveAccessibleDescription('Save "Track 1" as preset');
        expect(action).not.toHaveAttribute('title');
    });

    it('shows what it does as a tooltip under the pointer and still describes itself once', async () => {
        const action = renderAction();
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

        fireEvent.pointerMove(action, { pointerType: 'mouse' });

        expect(await screen.findByRole('tooltip')).toHaveTextContent('Save "Track 1" as preset');
        expect(action).toHaveAccessibleDescription('Save "Track 1" as preset');
        expect(action).not.toHaveAttribute('title');
    });

    it('shows the same tooltip on keyboard focus without adding it to the description', () => {
        const action = renderAction();
        const matches = action.matches.bind(action);
        // This environment does not work out `:focus-visible`, so the test says the focus came from the keyboard.
        vi.spyOn(action, 'matches').mockImplementation((selectors: string) => {
            if (selectors === ':focus-visible') {
                return true;
            }
            return matches(selectors);
        });

        act(() => action.focus());

        const tooltip = screen.getByRole('tooltip');
        expect(tooltip).toHaveTextContent('Save "Track 1" as preset');
        expect(tooltip.id).not.toBe('');
        expect(action.getAttribute('aria-describedby')?.split(' ')).not.toContain(tooltip.id);
        expect(action).toHaveAccessibleDescription('Save "Track 1" as preset');
    });

    it('runs its action on a press', () => {
        const onClick = vi.fn();
        const action = renderAction(onClick);

        fireEvent.click(action);

        expect(onClick).toHaveBeenCalledOnce();
    });
});
