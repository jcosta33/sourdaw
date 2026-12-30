import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { DawUtilityListRow } from '../DawUtilityListRow';

describe('DawUtilityListRow — title and subtitle', () => {
    it('renders title text', () => {
        render(<DawUtilityListRow title="Kick" />);
        expect(screen.getByText('Kick')).toBeInTheDocument();
    });

    it('renders subtitle when provided', () => {
        render(<DawUtilityListRow title="Kick" subtitle="808" />);
        expect(screen.getByText('808')).toBeInTheDocument();
    });

    it('does not render subtitle when omitted', () => {
        render(<DawUtilityListRow title="Kick" />);
        expect(screen.queryByText('808')).toBeNull();
    });
});

describe('DawUtilityListRow — slots', () => {
    it('renders startSlot when provided', () => {
        render(<DawUtilityListRow title="X" startSlot={<span data-testid="icon">I</span>} />);
        expect(screen.getByTestId('icon')).toBeInTheDocument();
    });

    it('renders endSlot when provided', () => {
        render(<DawUtilityListRow title="X" endSlot={<span data-testid="badge">B</span>} />);
        expect(screen.getByTestId('badge')).toBeInTheDocument();
    });
});

describe('DawUtilityListRow — onPress (interactive vs non-interactive)', () => {
    it('renders a button when onPress is provided', () => {
        render(<DawUtilityListRow title="X" onPress={vi.fn()} />);
        expect(screen.getByRole('button')).toBeInTheDocument();
    });

    it('renders a div (no role=button) when onPress is omitted', () => {
        const { container } = render(<DawUtilityListRow title="X" />);
        expect(container.querySelector('button')).toBeNull();
    });

    it('fires onPress when clicked', () => {
        const onPress = vi.fn();
        render(<DawUtilityListRow title="X" onPress={onPress} />);
        fireEvent.click(screen.getByRole('button'));
        expect(onPress).toHaveBeenCalledTimes(1);
    });
});
