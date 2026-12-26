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

    // main.css quiets a disabled `daw-key-quiet` button and everything in it; its own spec checks those rules.
    it('takes a pointer while it can be used and the quiet look, keeping its choice, while it cannot', () => {
        render(<DawChooserCard title="WAV" selection="multi-select" active disabled />);

        const card = screen.getByRole('button', { name: 'WAV' });
        expect(card).toHaveClass('cursor-pointer', 'daw-key-quiet', 'disabled:pointer-events-none');
        expect(card).toHaveClass('bg-choice-fill', 'daw-lamp');
        expect(card).toBeDisabled();
    });

    // A disabled key reads `--quiet-label` before the unavailable colour; `daw-quiet-chosen` sets it in main.css.
    it('keeps the label colour of a value on the chosen card only, while it cannot be used', () => {
        render(
            <>
                <DawChooserCard title="Chosen" selection="multi-select" active disabled />
                <DawChooserCard title="Other" selection="multi-select" disabled />
            </>
        );

        expect(screen.getByRole('button', { name: 'Chosen' })).toHaveClass('daw-quiet-chosen');
        expect(screen.getByRole('button', { name: 'Other' })).not.toHaveClass('daw-quiet-chosen');
    });

    it('lays the chosen card of a pick-one group flat and dims the rest', () => {
        render(
            <>
                <DawChooserCard title="Chosen" selection="pick-one" active />
                <DawChooserCard title="Other" selection="pick-one" />
            </>
        );

        const chosen = screen.getByRole('button', { name: 'Chosen' });
        const other = screen.getByRole('button', { name: 'Other' });
        expect(chosen).toHaveClass('bg-choice-fill', 'daw-forced-on', 'text-choice');
        expect(chosen).not.toHaveClass('daw-recess');
        expect(chosen).not.toHaveClass('daw-lamp');
        expect(chosen).not.toHaveClass('daw-flush');
        expect(other).toHaveClass('text-choice-idle');
        expect(other).not.toHaveClass('daw-flush');
        expect(other).not.toHaveClass('daw-recess');
    });

    it('gives every card of a multi-select group the lamp, a flat quiet fill when selected', () => {
        render(
            <>
                <DawChooserCard title="On" selection="multi-select" active />
                <DawChooserCard title="Off" selection="multi-select" />
            </>
        );

        const on = screen.getByRole('button', { name: 'On' });
        const off = screen.getByRole('button', { name: 'Off' });
        expect(on).toHaveClass('daw-lamp', 'bg-choice-fill', 'text-foreground', 'flex', 'items-start');
        expect(on).not.toHaveClass('daw-recess');
        expect(on).not.toHaveClass('daw-flush');
        expect(off).toHaveClass('daw-lamp', 'text-foreground', 'flex', 'items-start');
        expect(off).not.toHaveClass('daw-flush');
        expect(off).not.toHaveClass('daw-recess');
        expect(off).not.toHaveClass('text-choice-idle');
        expect(off).not.toHaveClass('daw-key-on');
    });

    it('keeps a pick-one card off the lamp and out of the flex row', () => {
        render(<DawChooserCard title="Pick" selection="pick-one" />);

        const pick = screen.getByRole('button', { name: 'Pick' });
        expect(pick).not.toHaveClass('daw-lamp');
        expect(pick).not.toHaveClass('flex');
    });

    it('keeps a card name that opens or adds something bright, never dimmer than its description', () => {
        render(<DawChooserCard title="Fermenter" description="Synth" />);

        const card = screen.getByRole('button', { name: /Fermenter/ });
        const description = screen.getByText('Synth');
        expect(description).toHaveClass('text-text-tertiary');
        expect(card).toHaveClass('text-foreground');
        expect(card).not.toHaveClass('text-choice-idle');
        expect(card).not.toHaveClass('text-text-tertiary');
    });

    it('announces pressed state on pick-one cards only, true on the chosen one', () => {
        render(
            <>
                <DawChooserCard title="Chosen" selection="pick-one" active />
                <DawChooserCard title="Other" selection="pick-one" />
                <DawChooserCard title="Many" selection="multi-select" active />
                <DawChooserCard title="Action" />
            </>
        );

        expect(screen.getByRole('button', { name: 'Chosen' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Other' })).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByRole('button', { name: 'Many' })).not.toHaveAttribute('aria-pressed');
        expect(screen.getByRole('button', { name: 'Action' })).not.toHaveAttribute('aria-pressed');
    });
});
