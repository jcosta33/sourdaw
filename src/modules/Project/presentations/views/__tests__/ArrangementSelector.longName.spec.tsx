import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { DropdownMenu, DropdownMenuContent } from '#/components/ui/dropdown-menu';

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

const menu = (
    <DropdownMenu open>
        <DropdownMenuContent>
            <ArrangementSelector />
        </DropdownMenuContent>
    </DropdownMenu>
);

describe('ArrangementSelector long names', () => {
    it('lets every box between the menu row and a long name shrink, so the name can take an ellipsis', () => {
        render(menu);
        fireEvent.click(screen.getByRole('menuitem', { name: 'Arrangement: Arrangement 1' }));

        const radio = screen.getByRole('menuitemradio', { name: longName });
        const name = within(radio).getByText(longName);

        // jsdom lays nothing out: this pins the classes the ellipsis needs, not the drawn result.
        expect(name).toHaveClass('truncate');
        // A flex child is as wide as its unwrapped text unless it may shrink below it.
        expect(name.parentElement).toHaveClass('min-w-0');
        expect(radio).toHaveClass('flex-1', 'min-w-0');
    });

    it('lets the menu row that opens the list take an ellipsis and keeps the whole name on it', () => {
        render(menu);
        const row = screen.getByRole('menuitem', { name: 'Arrangement: Arrangement 1' });
        const name = within(row).getByTitle('Arrangement 1');

        expect(name).toHaveClass('truncate', 'min-w-0');
    });
});
