import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { expectExternalProjectLink } from '../../__tests__/expectExternalProjectLink';
import { AlphaNoticeDialog } from '../AlphaNoticeDialog';

describe('AlphaNoticeDialog', () => {
    it('should render the notice when open', () => {
        const onOpenChange = vi.fn();
        render(<AlphaNoticeDialog open onOpenChange={onOpenChange} />);
        expect(screen.getByRole('dialog', { name: 'Alpha version 0.1.0' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Let me cook/ })).toBeInTheDocument();
    });

    it('should call onOpenChange(false) when dismissing', () => {
        const onOpenChange = vi.fn();
        render(<AlphaNoticeDialog open onOpenChange={onOpenChange} />);
        fireEvent.click(screen.getByRole('button', { name: /Let me cook/ }));
        expect(onOpenChange).toHaveBeenCalledWith(false);
    });

    it('shows the alpha version label', () => {
        render(<AlphaNoticeDialog open onOpenChange={vi.fn()} />);
        expect(screen.getByRole('heading', { name: 'Alpha version 0.1.0' })).toBeInTheDocument();
    });

    it('routes feedback and bug reports to GitHub', () => {
        render(<AlphaNoticeDialog open onOpenChange={vi.fn()} />);

        expectExternalProjectLink(
            screen.getByRole('link', { name: /Discussions/ }),
            'https://github.com/jcosta33/sourdaw/discussions'
        );
        expectExternalProjectLink(
            screen.getByRole('link', { name: /Report a bug/ }),
            'https://github.com/jcosta33/sourdaw/discussions/categories/bugs'
        );
    });

    it('says one thing about the alpha, and leaves the GitHub routes to the keys', () => {
        render(<AlphaNoticeDialog open onOpenChange={vi.fn()} />);
        expect(screen.getByText('This is an early alpha, and features will change.')).toBeInTheDocument();
        expect(screen.queryByText(/GitHub|overproofed/)).not.toBeInTheDocument();
    });

    it('uses appearance-aware tokens and a primary dismiss button', () => {
        render(<AlphaNoticeDialog open onOpenChange={vi.fn()} />);

        const dialog = screen.getByRole('dialog');
        const html = dialog.innerHTML;
        for (const token of ['text-white/', 'bg-white/', 'border-white/', 'hover:text-white', 'via-amber-300']) {
            expect(html).not.toContain(token);
        }
        for (const effect of ['blur', 'gradient', 'drop-shadow', 'animate-pulse']) {
            expect(html).not.toContain(effect);
        }

        expect(screen.getByRole('button', { name: /Let me cook/ })).toHaveAttribute('data-variant', 'primary');
        expect(screen.getByRole('button', { name: /Let me cook/ })).toHaveAttribute('data-size', 'xl');
        expect(screen.getByRole('heading', { name: /Alpha version/ })).toHaveClass('text-heading', 'text-text-primary');
        expect(screen.getByText('This is an early alpha, and features will change.')).toHaveClass(
            'text-text-secondary'
        );
        // The same dim as every other dialog, so it follows the theme.
        expect(document.querySelector('[data-slot="dialog-overlay"]')).toHaveClass('bg-bg-scrim');
    });

    it('names the dialog by its visible version heading and describes it with the body text', () => {
        render(<AlphaNoticeDialog open onOpenChange={vi.fn()} />);

        const dialog = screen.getByRole('dialog', { name: 'Alpha version 0.1.0' });
        expect(dialog).toHaveAccessibleDescription('This is an early alpha, and features will change.');
        expect(screen.getByRole('heading', { name: 'Alpha version 0.1.0' })).not.toHaveClass('sr-only');
        // The slot a notice stands above, so that it covers none of the three keys.
        const foot = document.querySelector('[data-slot="dialog-footer"]');
        expect(foot).toContainElement(screen.getByRole('button', { name: 'Let me cook' }));
        expect(foot).toContainElement(screen.getByRole('link', { name: 'Report a bug' }));
        expect(screen.queryByText(/Test Kitchen/)).not.toBeInTheDocument();
    });

    it('offers one button, the dismiss key, and no corner close', () => {
        render(<AlphaNoticeDialog open onOpenChange={vi.fn()} />);

        expect(screen.getAllByRole('button')).toEqual([screen.getByRole('button', { name: 'Let me cook' })]);
    });

    it('should call onOpenChange(false) on Escape', () => {
        const onOpenChange = vi.fn();
        render(<AlphaNoticeDialog open onOpenChange={onOpenChange} />);
        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
        expect(onOpenChange).toHaveBeenCalledWith(false);
    });
});
