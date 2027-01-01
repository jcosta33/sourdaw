import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { ArrangeEmptyStateShell } from '../ArrangeEmptyStateShell';

vi.mock('#/utils/Styles/cn', () => ({
    cn: (...inputs: (string | undefined | null | false)[]) => inputs.filter(Boolean).join(' '),
}));

describe('ArrangeEmptyStateShell', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should render without crashing', () => {
        render(
            <ArrangeEmptyStateShell>
                <span>Test Content</span>
            </ArrangeEmptyStateShell>
        );
        expect(screen.getByText('Test Content')).toBeInTheDocument();
    });

    it('should render children correctly', () => {
        render(
            <ArrangeEmptyStateShell>
                <div data-testid="child">Child Element</div>
            </ArrangeEmptyStateShell>
        );
        expect(screen.getByTestId('child')).toBeInTheDocument();
    });

    it('draws no edge, fill or shadow of its own', () => {
        const { container } = render(
            <ArrangeEmptyStateShell>
                <span>Content</span>
            </ArrangeEmptyStateShell>
        );
        expect(container.innerHTML).not.toMatch(/\b(border|bg-|shadow|ring|outline)/u);
    });

    it('should apply custom className', () => {
        const { container } = render(
            <ArrangeEmptyStateShell className="custom-class">
                <span>Content</span>
            </ArrangeEmptyStateShell>
        );
        expect(container.firstChild).toHaveClass('custom-class');
    });

    it('should pass through additional props', () => {
        render(
            <ArrangeEmptyStateShell data-testid="shell" aria-label="Empty state">
                <span>Content</span>
            </ArrangeEmptyStateShell>
        );
        const shell = screen.getByTestId('shell');
        expect(shell).toBeInTheDocument();
        expect(shell).toHaveAttribute('aria-label', 'Empty state');
    });
});
