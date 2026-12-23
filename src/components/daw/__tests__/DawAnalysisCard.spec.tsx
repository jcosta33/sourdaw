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

    it('keeps the body as the black inlay', () => {
        render(
            <DawAnalysisCard title="Spectrum" size="square">
                <span>body</span>
            </DawAnalysisCard>
        );
        expect(screen.getByText('body').parentElement).toHaveClass('daw-analysis-card');
    });
});
