import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { ChoiceCard } from '../ChoiceCard';

describe('ChoiceCard', () => {
    it('should render children', () => {
        render(<ChoiceCard>Option</ChoiceCard>);
        expect(screen.getByText('Option')).toBeInTheDocument();
    });

    it('keeps a plain card bright and never announces it as current', () => {
        render(<ChoiceCard selected>Plain</ChoiceCard>);
        const card = screen.getByText('Plain');
        expect(card).toHaveClass('text-foreground');
        expect(card).not.toHaveClass('text-choice-idle');
        expect(card).not.toHaveAttribute('aria-current');
    });

    it('dims an unchosen pick-one card to the idle choice token', () => {
        render(<ChoiceCard selection="pick-one">Other</ChoiceCard>);
        const card = screen.getByText('Other');
        expect(card).toHaveClass('text-choice-idle');
        expect(card).not.toHaveAttribute('aria-current');
    });

    it('brightens the chosen pick-one card and marks it current', () => {
        render(
            <ChoiceCard selection="pick-one" selected>
                Chosen
            </ChoiceCard>
        );
        const card = screen.getByText('Chosen');
        expect(card).toHaveClass('text-choice');
        expect(card).not.toHaveClass('text-choice-idle');
        expect(card).toHaveAttribute('aria-current', 'true');
    });

    it('lies the chosen pick-one card flat with the chosen row fill, not a pressed recess', () => {
        render(
            <ChoiceCard selection="pick-one" selected>
                Chosen
            </ChoiceCard>
        );
        const card = screen.getByText('Chosen');
        expect(card).toHaveClass('bg-choice-fill', 'daw-forced-on', 'p-[9px]');
        expect(card).not.toHaveClass('daw-recess');
        expect(card).not.toHaveClass('border');
    });

    it('lies a chosen plain card flat too, keeping its bright label', () => {
        render(<ChoiceCard selected>Plain</ChoiceCard>);
        const card = screen.getByText('Plain');
        expect(card).toHaveClass('bg-choice-fill', 'daw-forced-on', 'text-foreground');
        expect(card).not.toHaveClass('daw-recess');
    });

    it('hovers an unchosen pick-one card to the half fill', () => {
        render(<ChoiceCard selection="pick-one">Other</ChoiceCard>);
        const card = screen.getByText('Other');
        expect(card).toHaveClass('hover:bg-choice-fill-hover', 'hover:text-choice', 'border', 'p-2');
    });

    it('keeps the plain idle card on its surface hover', () => {
        render(<ChoiceCard>Idle</ChoiceCard>);
        const card = screen.getByText('Idle');
        expect(card).toHaveClass('hover:bg-surface-raised');
        expect(card).not.toHaveClass('hover:bg-choice-fill-hover');
    });
});
