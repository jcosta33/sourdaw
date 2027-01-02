import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { InviteCodeRow } from '../InviteCodeRow';

describe('InviteCodeRow', () => {
    it('calls onCopy when the Copy button is clicked', () => {
        const onCopy = vi.fn();
        render(<InviteCodeRow value="abc-123" copied={false} onCopy={onCopy} />);
        const button = screen.getByRole('button', { name: 'Copy invite code' });
        expect(button).toHaveTextContent('Copy');
        fireEvent.click(button);
        expect(onCopy).toHaveBeenCalled();
    });

    it('exposes the full invite to AT even when the visible text is truncated', () => {
        const fullInvite = 'x'.repeat(60);
        const { container } = render(<InviteCodeRow value={fullInvite} copied={false} onCopy={vi.fn()} />);
        const code = container.querySelector('code');
        expect(code?.textContent).toBe(`${'x'.repeat(40)}...`);
        expect(code).toHaveAttribute('aria-label', fullInvite);
    });

    it('shows "Copied" and a check icon once copied is true', () => {
        const { container } = render(<InviteCodeRow value="abc-123" copied onCopy={vi.fn()} />);
        const button = screen.getByRole('button', { name: 'Copied invite code' });
        expect(button).toHaveTextContent('Copied');
        expect(container.querySelector('svg path')?.getAttribute('d')).toBe('M2.8 8.4 6.4 12 13.2 4.4');
    });

    it('does not truncate a value at or under 40 characters', () => {
        const value = 'x'.repeat(40);
        const { container } = render(<InviteCodeRow value={value} copied={false} onCopy={vi.fn()} />);
        expect(container.querySelector('code')?.textContent).toBe(value);
    });

    it('merges a custom className onto the row', () => {
        const { container } = render(
            <InviteCodeRow value="abc-123" copied={false} onCopy={vi.fn()} className="custom-row" />
        );
        expect(container.firstElementChild).toHaveClass('custom-row');
    });
});
