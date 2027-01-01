import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { SearchSummary } from '../SearchSummary';

describe('SearchSummary', () => {
    it('should pluralize results copy', () => {
        render(<SearchSummary count={3} query="pad" />);
        expect(screen.getByText('3 results for "pad"')).toBeInTheDocument();
    });

    it('should use singular for one result', () => {
        render(<SearchSummary count={1} query="bass" />);
        expect(screen.getByText('1 result for "bass"')).toBeInTheDocument();
    });

    it('draws the count in plain sentence case in the meta colour', () => {
        render(<SearchSummary count={2} query="pad" />);
        const summary = screen.getByText('2 results for "pad"');

        expect(summary).toHaveClass('text-[11px]', 'text-[var(--color-browser-row-meta)]', 'px-1');
        expect(summary).not.toHaveClass('uppercase', 'tracking-widest');
    });
});
