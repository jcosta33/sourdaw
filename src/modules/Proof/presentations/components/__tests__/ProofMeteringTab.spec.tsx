import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_PATCH, cloneProofPatch, type ProofPatch } from '../../../models/ProofPatch';
import { ProofMeteringTab, type ProofMeteringTabProps } from '../ProofMeteringTab';

function makePatch(overrides: Partial<ProofPatch> = {}): ProofPatch {
    return { ...cloneProofPatch(DEFAULT_PATCH), ...overrides };
}

function renderMeteringTab(overrides: Partial<ProofMeteringTabProps> = {}) {
    const onResetLoudness = vi.fn();
    const utils = render(
        <ProofMeteringTab
            patch={makePatch()}
            samples={[-18, -16, -14, -12]}
            inputLufs={-19.4}
            outputLufs={-12.2}
            integratedLufs={-13.2}
            correlation={0.86}
            analyserStatus="active"
            fftData={new Float32Array(2048).fill(-20)}
            fftVersion={1}
            sampleRate={48_000}
            fftSize={4096}
            hasAlert={false}
            onResetLoudness={onResetLoudness}
            {...overrides}
        />
    );
    return { ...utils, onResetLoudness };
}

describe('ProofMeteringTab', () => {
    it('renders Loudness, Gain applied, Reset loudness, Tonal balance, and Correlation screens', () => {
        const { onResetLoudness } = renderMeteringTab();

        const loudnessSvg = within(screen.getByRole('region', { name: 'Loudness' })).getByRole('img');
        expect(loudnessSvg).toHaveAttribute('width', '880');
        expect(loudnessSvg).toHaveAttribute('height', '256');
        expect(within(loudnessSvg).getByText('Streaming −14')).toBeInTheDocument();
        expect(loudnessSvg.querySelector('[data-testid="metering-integrated-marker"]')).toBeInTheDocument();

        const gainRegion = screen.getByRole('region', { name: 'Gain applied' });
        expect(within(gainRegion).getByText('+7.2')).toBeInTheDocument();
        const gainSvg = within(gainRegion).getByRole('img');
        expect(gainSvg).toHaveAttribute('width', '250');
        expect(gainSvg).toHaveAttribute('height', '116');

        const resetButton = within(gainRegion).getByRole('button', { name: 'Reset loudness' });
        fireEvent.click(resetButton);
        expect(onResetLoudness).toHaveBeenCalledOnce();

        const tonalRegion = screen.getByRole('region', { name: 'Tonal balance' });
        const tonalSvg = within(tonalRegion).getByRole('img');
        expect(tonalSvg).toHaveAttribute('width', '880');
        expect(tonalSvg).toHaveAttribute('height', '220');
        expect(within(tonalRegion).queryByRole('status')).not.toBeInTheDocument();

        const corrRegion = screen.getByRole('region', { name: 'Correlation' });
        expect(within(corrRegion).getByText('+0.86')).not.toHaveClass('proof-met-danger');
        const corrSvg = within(corrRegion).getByRole('img');
        expect(corrSvg).toHaveAttribute('width', '250');
        expect(corrSvg).toHaveAttribute('height', '126');
    });

    it('announces correlation alert below 0.3, unavailable analyser status, custom target, and alert sizing', () => {
        renderMeteringTab({
            patch: makePatch({ target: 'custom', targetLufs: -18 }),
            integratedLufs: -100,
            correlation: 0.24,
            analyserStatus: 'unavailable',
            fftData: null,
            hasAlert: true,
        });

        const loudnessSvg = within(screen.getByRole('region', { name: 'Loudness' })).getByRole('img');
        expect(loudnessSvg).toHaveAttribute('height', '228');
        expect(within(loudnessSvg).getByText('Custom −18')).toBeInTheDocument();
        expect(loudnessSvg.querySelector('[data-testid="metering-integrated-marker"]')).toBeNull();

        const gainSvg = within(screen.getByRole('region', { name: 'Gain applied' })).getByRole('img');
        expect(gainSvg).toHaveAttribute('height', '88');

        expect(screen.getByRole('status')).toHaveTextContent(
            'Spectrum analyser unavailable — showing the target curve only'
        );

        const corrAlert = screen.getByRole('alert', { name: 'Correlation out of range: +0.24' });
        expect(corrAlert).toHaveAttribute('aria-live', 'polite');
        expect(corrAlert).toHaveClass('proof-met-danger');
    });
});
