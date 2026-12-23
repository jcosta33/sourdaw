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

    it('takes one grid column when square', () => {
        render(
            <DawAnalysisCard data-testid="card" title="Goniometer" size="square">
                <span>body</span>
            </DawAnalysisCard>
        );
        expect(screen.getByTestId('card')).not.toHaveClass('col-span-2', 'col-span-full');
    });

    it('spans two grid columns when wide', () => {
        render(
            <DawAnalysisCard data-testid="card" title="Spectrum" size="wide">
                <span>body</span>
            </DawAnalysisCard>
        );
        expect(screen.getByTestId('card')).toHaveClass('col-span-2');
    });

    it('takes the full row at a short height when full', () => {
        render(
            <DawAnalysisCard data-testid="card" title="Phase Correlation" size="full">
                <span>body</span>
            </DawAnalysisCard>
        );
        expect(screen.getByTestId('card')).toHaveClass('col-span-full', 'h-24', 'self-start');
    });

    it('gives the header the same fixed height with and without detail', () => {
        const { unmount } = render(
            <DawAnalysisCard title="Spectrum" size="square">
                <span>body</span>
            </DawAnalysisCard>
        );
        const headerWithoutDetail = screen.getByRole('heading', { name: 'Spectrum' }).parentElement;
        expect(headerWithoutDetail).toHaveClass('h-13');
        unmount();

        render(
            <DawAnalysisCard title="Spectrum" detail="Live" size="square">
                <span>body</span>
            </DawAnalysisCard>
        );
        const headerWithDetail = screen.getByRole('heading', { name: 'Spectrum' }).parentElement;
        expect(headerWithDetail).toHaveClass('h-13');
        expect(headerWithDetail).not.toHaveClass('min-h-11');
    });

    it('keeps the body as the black inlay', () => {
        render(
            <DawAnalysisCard title="Spectrum" size="square">
                <span>body</span>
            </DawAnalysisCard>
        );
        expect(screen.getByText('body').parentElement).toHaveClass('daw-analysis-card');
    });
});
