import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { DawChooserCard } from '../DawChooserCard';

describe('DawChooserCard', () => {
    it('should render slots and handle click', () => {
        const onClick = vi.fn();
        render(
            <DawChooserCard
                title="Option A"
                description="Desc"
                startSlot={<span data-testid="s">i</span>}
                badge={<span data-testid="b">new</span>}
                onClick={onClick}
            />
        );
        expect(screen.getByText('Option A')).toBeInTheDocument();
        expect(screen.getByText('Desc')).toBeInTheDocument();
        expect(screen.getByTestId('s')).toBeInTheDocument();
        expect(screen.getByTestId('b')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button'));
        expect(onClick).toHaveBeenCalled();
    });

    it('presses the chosen card of a pick-one group and dims the rest', () => {
        render(
            <>
                <DawChooserCard title="Chosen" active />
                <DawChooserCard title="Other" />
            </>
        );

        const chosen = screen.getByRole('button', { name: 'Chosen' });
        const other = screen.getByRole('button', { name: 'Other' });
        expect(chosen).toHaveClass('daw-recess', 'text-choice');
        expect(chosen).not.toHaveClass('daw-lamp', 'daw-flush');
        expect(other).toHaveClass('daw-flush', 'text-choice-idle');
        expect(other).not.toHaveClass('daw-recess');
    });

    it('lights a lamp on each selected card of a multi-select group and keeps the other names normal', () => {
        render(
            <>
                <DawChooserCard title="On" selection="multi-select" active />
                <DawChooserCard title="Off" selection="multi-select" />
            </>
        );

        const on = screen.getByRole('button', { name: 'On' });
        const off = screen.getByRole('button', { name: 'Off' });
        expect(on).toHaveClass('daw-recess', 'daw-lamp', 'text-foreground');
        expect(off).toHaveClass('daw-flush', 'text-foreground');
        expect(off).not.toHaveClass('daw-recess', 'daw-lamp', 'text-choice-idle');
    });
});
