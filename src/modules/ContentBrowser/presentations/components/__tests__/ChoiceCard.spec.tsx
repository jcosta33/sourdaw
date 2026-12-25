import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { ChoiceCard } from '../ChoiceCard';

describe('ChoiceCard — children rendering', () => {
    it('renders children', () => {
        render(<ChoiceCard>Content</ChoiceCard>);
        expect(screen.getByText('Content')).toBeInTheDocument();
    });
});

describe('ChoiceCard — interactive prop', () => {
    it('passes onClick through spread props', () => {
        const onClick = vi.fn();
        render(<ChoiceCard onClick={onClick}>Click me</ChoiceCard>);
        fireEvent.click(screen.getByText('Click me'));
        expect(onClick).toHaveBeenCalledTimes(1);
    });

    it('renders without onClick when interactive is false', () => {
        render(<ChoiceCard interactive={false}>Static</ChoiceCard>);
        expect(screen.getByText('Static')).toBeInTheDocument();
    });
});

describe('ChoiceCard — selected prop', () => {
    it('renders children when selected is true', () => {
        render(<ChoiceCard selected>Selected content</ChoiceCard>);
        expect(screen.getByText('Selected content')).toBeInTheDocument();
    });

    it('renders children when selected is false', () => {
        render(<ChoiceCard selected={false}>Unselected</ChoiceCard>);
        expect(screen.getByText('Unselected')).toBeInTheDocument();
    });
});

describe('ChoiceCard — chosen look', () => {
    it('lies flat with the chosen row fill, not a pressed recess', () => {
        render(<ChoiceCard selected>Chosen</ChoiceCard>);
        const card = screen.getByText('Chosen');
        expect(card).toHaveClass('bg-choice-fill', 'daw-forced-on', 'text-choice');
        expect(card).not.toHaveClass('daw-recess');
    });

    it('keeps the idle size: the chosen card has no border and its pixel is padding', () => {
        render(<ChoiceCard selected>Chosen</ChoiceCard>);
        const card = screen.getByText('Chosen');
        expect(card).toHaveClass('p-[9px]');
        expect(card).not.toHaveClass('border');
        expect(card).not.toHaveClass('p-2');
    });

    it('keeps the forced-colour edge on the chosen card', () => {
        render(<ChoiceCard selected>Chosen</ChoiceCard>);
        expect(screen.getByText('Chosen')).toHaveClass('forced-colors:outline-solid');
    });

    it('hovers an unchosen card to the half fill', () => {
        render(<ChoiceCard>Idle</ChoiceCard>);
        const card = screen.getByText('Idle');
        expect(card).toHaveClass('border', 'p-2', 'hover:bg-choice-fill-hover', 'hover:text-choice');
        expect(card).not.toHaveClass('daw-recess');
    });

    it('does not hover the chosen card', () => {
        render(<ChoiceCard selected>Chosen</ChoiceCard>);
        expect(screen.getByText('Chosen')).not.toHaveClass('hover:bg-choice-fill-hover');
    });
});

describe('ChoiceCard — native div props', () => {
    it('passes through data-testid', () => {
        render(<ChoiceCard data-testid="my-card">Test</ChoiceCard>);
        expect(screen.getByTestId('my-card')).toBeInTheDocument();
    });

    it('passes through aria-label', () => {
        render(<ChoiceCard aria-label="A card">Test</ChoiceCard>);
        expect(screen.getByLabelText('A card')).toBeInTheDocument();
    });
});
