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
});
