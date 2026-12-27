import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { DawAnalysisCard } from '../DawAnalysisCard';

describe('DawAnalysisCard', () => {
    it('should render title detail footer and children', () => {
        render(
            <DawAnalysisCard title="Spectrum" detail="Live" size="square" footer={<span>ft</span>}>
                <span>body</span>
            </DawAnalysisCard>
        );
        expect(screen.getByRole('heading', { name: 'Spectrum' })).toBeInTheDocument();
        expect(screen.getByText('Live')).toBeInTheDocument();
        expect(screen.getByText('body')).toBeInTheDocument();
        expect(screen.getByText('ft')).toBeInTheDocument();
    });

    it('takes one square tile when square', () => {
        render(
            <DawAnalysisCard data-testid="card" title="Goniometer" size="square">
                <span>body</span>
            </DawAnalysisCard>
        );
        expect(screen.getByTestId('card')).toHaveClass('h-38', 'grow', 'basis-35');
    });

    it('takes two tiles of width when wide', () => {
        render(
            <DawAnalysisCard data-testid="card" title="Spectrum" size="wide">
                <span>body</span>
            </DawAnalysisCard>
        );
        expect(screen.getByTestId('card')).toHaveClass('h-38', 'grow-2', 'basis-72');
    });

    it('takes the full row at a short height when full', () => {
        render(
            <DawAnalysisCard data-testid="card" title="Phase Correlation" size="full">
                <span>body</span>
            </DawAnalysisCard>
        );
        expect(screen.getByTestId('card')).toHaveClass('h-18', 'basis-full');
    });

    it.each([
        ['square', 'max-w-[253px]'],
        ['wide', 'max-w-[514px]'],
    ] as const)('stops a fixed-display %s card at its maximum width', (size, maxWidth) => {
        render(
            <DawAnalysisCard data-testid="card" title="Fixed" size={size} fixedDisplay>
                <span>body</span>
            </DawAnalysisCard>
        );
        expect(screen.getByTestId('card')).toHaveClass(maxWidth);
    });

    it('lets a fixed-display full card grow without a maximum width', () => {
        render(
            <DawAnalysisCard data-testid="card" title="Fixed" size="full" fixedDisplay>
                <span>body</span>
            </DawAnalysisCard>
        );
        expect(screen.getByTestId('card').className).not.toContain('max-w-');
    });

    it('leaves a card without fixedDisplay free to grow past any maximum width', () => {
        render(
            <DawAnalysisCard data-testid="card" title="Stretchy" size="square">
                <span>body</span>
            </DawAnalysisCard>
        );
        expect(screen.getByTestId('card').className).not.toContain('max-w-');
    });

    it('gives the header the same fixed height with and without detail', () => {
        const { unmount } = render(
            <DawAnalysisCard title="Spectrum" size="square">
                <span>body</span>
            </DawAnalysisCard>
        );
        const headerWithoutDetail = screen.getByRole('heading', { name: 'Spectrum' }).parentElement;
        expect(headerWithoutDetail).toHaveClass('h-7.5', 'shrink-0', 'px-1');
        unmount();

        render(
            <DawAnalysisCard title="Spectrum" detail="Live" size="square">
                <span>body</span>
            </DawAnalysisCard>
        );
        const headerWithDetail = screen.getByRole('heading', { name: 'Spectrum' }).parentElement;
        expect(headerWithDetail).toHaveClass('h-7.5', 'shrink-0', 'px-1');
        expect(headerWithDetail).not.toHaveClass('min-h-11');
    });

    it('keeps the caption to one truncated line 2px below the title', () => {
        render(
            <DawAnalysisCard title="Spectrum" detail="Level by frequency" size="square">
                <span>body</span>
            </DawAnalysisCard>
        );
        expect(screen.getByText('Level by frequency')).toHaveClass('mt-0.5', 'truncate');
    });

    it('offers the whole caption as a tooltip when the detail is text', () => {
        render(
            <DawAnalysisCard title="Spectrum" detail="Level by frequency" size="square">
                <span>body</span>
            </DawAnalysisCard>
        );
        expect(screen.getByText('Level by frequency')).toHaveAttribute('title', 'Level by frequency');
    });

    it('marks the whole card, heading and body together, as the analysis card slot', () => {
        render(
            <DawAnalysisCard title="Spectrum" size="square">
                <span>body</span>
            </DawAnalysisCard>
        );
        const card = screen.getByRole('heading', { name: 'Spectrum' }).closest('[data-slot="analysis-card"]');
        expect(card).toContainElement(screen.getByText('body'));
    });

    it('gives the body the inlay classes and drops the shadow of the screen inside it', () => {
        render(
            <DawAnalysisCard title="Spectrum" size="square">
                <span>body</span>
            </DawAnalysisCard>
        );
        const inlay = screen.getByText('body').parentElement;
        expect(inlay).toHaveClass('daw-analysis-card', '**:data-screen:shadow-none');
        expect(inlay).toHaveClass('px-1.5', 'pt-1', 'pb-1.5');
    });
});
