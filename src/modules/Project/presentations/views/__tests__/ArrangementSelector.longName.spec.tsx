import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { ArrangementSelector } from '../ArrangementSelector';

const longName = 'Extended club arrangement with the second drop moved earlier';

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn(() => ({
        arrangements: [
            { id: 'arr-1', name: 'Arrangement 1' },
            { id: 'arr-2', name: longName },
        ],
        activeArrangementId: 'arr-1',
    })),
}));

describe('ArrangementSelector long names', () => {
    it('lets every box between the menu row and a long name shrink, so the name can take an ellipsis', () => {
        render(
            <TooltipProvider>
                <ArrangementSelector />
            </TooltipProvider>
        );
        fireEvent.click(screen.getByRole('button', { name: 'Arrangement selector' }));

        const radio = screen.getByRole('menuitemradio', { name: longName });
        const name = within(radio).getByText(longName);

        // jsdom lays nothing out: this pins the classes the ellipsis needs, not the drawn result.
        expect(name).toHaveClass('truncate');
        // A flex child is as wide as its unwrapped text unless it may shrink below it.
        expect(name.parentElement).toHaveClass('min-w-0');
        expect(radio).toHaveClass('flex-1', 'min-w-0');
    });

    it('lets the trigger shrink around its name and keeps the whole name on it', () => {
        render(
            <TooltipProvider>
                <ArrangementSelector />
            </TooltipProvider>
        );
        const trigger = screen.getByRole('button', { name: 'Arrangement selector' });
        const name = within(trigger).getByText('Arrangement 1');

        expect(name).toHaveClass('truncate');
        expect(name).toHaveAttribute('title', 'Arrangement 1');
        expect(trigger).toHaveClass('min-w-0', 'max-w-full', 'shrink');
        expect(trigger).not.toHaveClass('shrink-0');
        expect(trigger.parentElement).toHaveClass('min-w-0');
        // The title row sizes the selector by this mark.
        expect(trigger.parentElement).toHaveAttribute('data-arrangement-selector');
    });
});
