import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { EmptyState } from '../EmptyState';

describe('EmptyState', () => {
    it('should render message', () => {
        render(<EmptyState message="No items" />);
        expect(screen.getByText('No items')).toBeTruthy();
    });

    it('renders a different message verbatim', () => {
        render(<EmptyState message="No samples found in this folder" />);
        expect(screen.getByText('No samples found in this folder')).toBeTruthy();
    });

    it('is one plain sentence at the group titles inset, at full opacity', () => {
        const { container } = render(<EmptyState message="No items" />);
        const sentence = screen.getByText('No items');

        expect(container.firstElementChild).toBe(sentence);
        expect(sentence.tagName).toBe('P');
        expect(sentence).toHaveClass('px-1', 'text-xs', 'leading-[1.3]', 'text-text-secondary');
        expect(sentence.className).not.toMatch(/opacity-|text-center/);
    });
});
