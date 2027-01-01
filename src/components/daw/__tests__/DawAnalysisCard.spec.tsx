import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DawAnalysisCard, DawAnalysisRecess } from '../DawAnalysisCard';

describe('DawAnalysisCard', () => {
    it('renders a single title line and children inside the analysis card slot', () => {
        render(
            <DawAnalysisCard title="Spectrum">
                <span>body</span>
            </DawAnalysisCard>
        );
        const heading = screen.getByRole('heading', { name: 'Spectrum' });
        const card = heading.closest('[data-slot="analysis-card"]');
        expect(heading).toHaveClass('shrink-0', 'truncate', 'text-[11px]', 'leading-[15px]', 'text-text-name');
        expect(card).toHaveClass('min-h-0', 'min-w-0', 'gap-1.5', 'px-2.5', 'py-2');
        expect(card).toContainElement(screen.getByText('body'));
    });

    it('places children inside a flat daw-screen recess by default', () => {
        render(
            <DawAnalysisCard title="Spectrum">
                <span>body</span>
            </DawAnalysisCard>
        );
        const recess = screen.getByText('body').closest('[data-slot="analysis-recess"]');
        expect(recess).toHaveClass(
            'daw-screen',
            'relative',
            'flex',
            'min-h-0',
            'flex-1',
            'items-center',
            'justify-center',
            'overflow-hidden',
            'rounded-sm',
            '**:data-screen:shadow-none'
        );
    });

    it('stacks children without an outer recess when recessed is false', () => {
        render(
            <DawAnalysisCard title="Stereo" recessed={false}>
                <DawAnalysisRecess>
                    <span>goniometer</span>
                </DawAnalysisRecess>
                <DawAnalysisRecess>
                    <span>phase</span>
                </DawAnalysisRecess>
            </DawAnalysisCard>
        );
        const card = screen.getByRole('heading', { name: 'Stereo' }).closest('[data-slot="analysis-card"]');
        const body = card?.children[1];
        expect(body).not.toHaveAttribute('data-slot', 'analysis-recess');
        expect(body).toHaveClass('flex', 'flex-col', 'min-h-0', 'flex-1', 'gap-1.5');
        expect(card?.querySelectorAll('[data-slot="analysis-recess"]')).toHaveLength(2);
    });

    it('forwards className and HTML attributes to DawAnalysisCard', () => {
        render(
            <DawAnalysisCard data-testid="card" title="LUFS" className="border-l border-border-soft">
                <span>body</span>
            </DawAnalysisCard>
        );
        expect(screen.getByTestId('card')).toHaveClass('border-l', 'border-border-soft', 'min-h-0', 'px-2.5', 'py-2');
    });

    it('renders DawAnalysisRecess with daw-screen styling and forwarded className', () => {
        render(
            <DawAnalysisRecess data-testid="recess" className="h-7 shrink-0">
                <span>meter</span>
            </DawAnalysisRecess>
        );
        const recess = screen.getByTestId('recess');
        expect(recess).toHaveAttribute('data-slot', 'analysis-recess');
        expect(recess).toHaveClass('daw-screen', '**:data-screen:shadow-none', 'h-7', 'shrink-0');
        expect(recess).toContainElement(screen.getByText('meter'));
    });
});
