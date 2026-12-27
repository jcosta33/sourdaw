import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { type BounceOptions } from '../../../useCases/freezeBounce/bounceTrack';
import { BounceOptionsDialog } from '../BounceOptionsDialog';

const renderWithTooltip = (ui: React.ReactElement) => render(<TooltipProvider>{ui}</TooltipProvider>);

const track = { name: 'Guitar' };

describe('BounceOptionsDialog', () => {
    it('rejects an out-of-range normalization value and keeps the prior selection', () => {
        const onConfirm = vi.fn();
        const onOpenChange = vi.fn();
        renderWithTooltip(<BounceOptionsDialog track={track} open onOpenChange={onOpenChange} onConfirm={onConfirm} />);
        const selects = screen.getAllByRole('combobox');
        const normalizationSelect = selects[0]!;
        // Drive the type guard's false branch with a value the <option>s never produce.
        fireEvent.change(normalizationSelect, { target: { value: 'bogus' } });
        // Confirming must carry the default 'protection', not 'bogus'.
        fireEvent.click(screen.getByRole('button', { name: 'Render' }));
        const opts = onConfirm.mock.calls[0]![0] as BounceOptions;
        expect(opts.normalization).toBe('protection');
    });

    it('accepts a valid normalization selection', () => {
        const onConfirm = vi.fn();
        const onOpenChange = vi.fn();
        renderWithTooltip(<BounceOptionsDialog track={track} open onOpenChange={onOpenChange} onConfirm={onConfirm} />);
        const selects = screen.getAllByRole('combobox');
        fireEvent.change(selects[0]!, { target: { value: 'full' } });
        fireEvent.click(screen.getByRole('button', { name: 'Render' }));
        const opts = onConfirm.mock.calls[0]![0] as BounceOptions;
        expect(opts.normalization).toBe('full');
    });

    it('rejects an out-of-range tail-handling value and keeps the prior selection', () => {
        const onConfirm = vi.fn();
        const onOpenChange = vi.fn();
        renderWithTooltip(<BounceOptionsDialog track={track} open onOpenChange={onOpenChange} onConfirm={onConfirm} />);
        const selects = screen.getAllByRole('combobox');
        const tailSelect = selects[1]!;
        fireEvent.change(tailSelect, { target: { value: 'bogus' } });
        fireEvent.click(screen.getByRole('button', { name: 'Render' }));
        const opts = onConfirm.mock.calls[0]![0] as BounceOptions;
        expect(opts.tailHandling).toBe('auto');
    });

    it('accepts a valid tail-handling selection', () => {
        const onConfirm = vi.fn();
        const onOpenChange = vi.fn();
        renderWithTooltip(<BounceOptionsDialog track={track} open onOpenChange={onOpenChange} onConfirm={onConfirm} />);
        const selects = screen.getAllByRole('combobox');
        fireEvent.change(selects[1]!, { target: { value: 'manual' } });
        fireEvent.click(screen.getByRole('button', { name: 'Render' }));
        const opts = onConfirm.mock.calls[0]![0] as BounceOptions;
        expect(opts.tailHandling).toBe('manual');
    });

    it('gives the title, description and footer the Export dialog’s classes', () => {
        renderWithTooltip(<BounceOptionsDialog track={track} open onOpenChange={vi.fn()} onConfirm={vi.fn()} />);

        const title = screen.getByRole('heading', { name: 'Bounce Guitar' });
        const description = screen.getByText('Render this track to a high-quality audio clip.');
        const footer = screen.getByRole('button', { name: 'Render' }).parentElement;

        expect(title).toHaveClass('text-base', 'font-semibold');
        expect(title).not.toHaveClass('tracking-tight');
        expect(description).toHaveClass('mt-0.5', 'text-xs', 'tracking-wide', 'text-muted-foreground');
        expect(description).not.toHaveClass('tracking-tight');
        expect(footer).toHaveClass('px-6');
    });

    it('announces the chosen destination as pressed, and moves that with a click', () => {
        renderWithTooltip(<BounceOptionsDialog track={track} open onOpenChange={vi.fn()} onConfirm={vi.fn()} />);
        const newTrack = screen.getByRole('button', { name: /^New Track/ });
        const replace = screen.getByRole('button', { name: /^Replace/ });

        expect(newTrack).toHaveAttribute('aria-pressed', 'true');
        expect(replace).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(replace);

        expect(newTrack).toHaveAttribute('aria-pressed', 'false');
        expect(replace).toHaveAttribute('aria-pressed', 'true');
    });
});
