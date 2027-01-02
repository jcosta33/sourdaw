import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_PATCH, cloneProofPatch, type ProofPatch } from '../../../models/ProofPatch';
import { DITHER_BITS_OFF_TOOLTIP, LIMITER_PASSAGE_TOOLTIP } from '../../helpers/proofLimiterMath';
import { ProofLimiterTab, type ProofLimiterTabProps } from '../ProofLimiterTab';

function makePatch(overrides: Partial<ProofPatch> = {}): ProofPatch {
    return { ...cloneProofPatch(DEFAULT_PATCH), ...overrides };
}

function renderLimiterTab(overrides: Partial<ProofLimiterTabProps> = {}) {
    const onPatchChange = vi.fn<ProofLimiterTabProps['onPatchChange']>();
    const utils = render(
        <ProofLimiterTab
            patch={makePatch()}
            limiterGrDb={-2.2}
            truePeakDb={-1.0}
            beforeTap={{ peakL: 1.2, peakR: 0.5 }}
            afterTap={{ peakL: -1.0, peakR: -1.2 }}
            hasAlert={false}
            gestureOwner={0}
            onPatchChange={onPatchChange}
            {...overrides}
        />
    );
    return { ...utils, onPatchChange };
}

describe('ProofLimiterTab', () => {
    it('renders Reduction, True peak/Before/After, 3 knobs, tap meters, Limiting & Dither screens', () => {
        renderLimiterTab();

        const limiterCol = screen.getByRole('region', { name: 'Limiter' });
        expect(within(limiterCol).getByText('2.2')).toBeInTheDocument();
        const truePeakValue = within(limiterCol).getByText('True peak').nextElementSibling;
        expect(truePeakValue).toHaveTextContent('−1.0 dBTP');
        expect(truePeakValue).not.toHaveClass('proof-lim-danger');
        expect(within(limiterCol).getByText('+1.2 dB')).toBeInTheDocument();
        expect(within(limiterCol).getByText('−1.0 dB')).toBeInTheDocument();

        expect(screen.getByRole('slider', { name: 'Limiter ceiling' })).toHaveAttribute('aria-valuetext', '−1.0 dBTP');
        expect(screen.getByRole('slider', { name: 'Limiter lookahead' })).toHaveAttribute('aria-valuetext', '5.0 ms');
        expect(screen.getByRole('slider', { name: 'Limiter release' })).toHaveAttribute('aria-valuetext', '100 ms');

        expect(screen.getByRole('group', { name: 'Before the limiter peak' })).toBeInTheDocument();
        expect(screen.getByRole('group', { name: 'After the limiter peak' })).toBeInTheDocument();

        const limitingRegion = screen.getByRole('region', { name: 'Limiting' });
        expect(limitingRegion).toHaveAttribute('title', LIMITER_PASSAGE_TOOLTIP);
        const limitingSvg = within(limitingRegion).getByRole('img');
        expect(limitingSvg).toHaveAttribute('width', '858');
        expect(limitingSvg).toHaveAttribute('height', '336');

        const ditherGroup = screen.getByRole('radiogroup', { name: 'Dither' });
        const ditherLabels = within(ditherGroup)
            .getAllByRole('radio')
            .map((r) => r.textContent);
        expect(ditherLabels).toEqual(['Off', 'TPDF', 'Noise shaped']);
        const bitsGroup = screen.getByRole('radiogroup', { name: 'Bits' });
        const bitsLabels = within(bitsGroup)
            .getAllByRole('radio')
            .map((r) => r.textContent);
        expect(bitsLabels).toEqual(['16', '24']);
        expect(bitsGroup.parentElement).toHaveAttribute('title', DITHER_BITS_OFF_TOOLTIP);

        const ditherSvg = within(screen.getByRole('region', { name: 'Dither result' })).getByRole('img');
        expect(ditherSvg).toHaveAttribute('width', '878');
        expect(ditherSvg).toHaveAttribute('height', '140');
    });

    it('highlights True peak danger above -1 dBTP and clears Bits tooltip when Dither is active', () => {
        renderLimiterTab({
            patch: makePatch({ ditherMode: 'tpdf', ditherBits: 24 }),
            truePeakDb: -0.6,
        });

        expect(screen.getByText('−0.6 dBTP')).toHaveClass('proof-lim-danger');
        const bitsGroup = screen.getByRole('radiogroup', { name: 'Bits' });
        expect(bitsGroup.parentElement).not.toHaveAttribute('title');
        expect(within(bitsGroup).getByRole('radio', { name: '24' })).toHaveAttribute('aria-checked', 'true');
    });

    it('emits patch edits for Ceiling, Lookahead, Release, Dither mode, and Bits', () => {
        const { onPatchChange } = renderLimiterTab();

        const ceiling = screen.getByRole('slider', { name: 'Limiter ceiling' });
        fireEvent.keyDown(ceiling, { key: 'ArrowUp' });
        fireEvent.keyUp(ceiling, { key: 'ArrowUp' });
        expect(onPatchChange).toHaveBeenCalledWith(expect.objectContaining({ key: 'limCeiling', isTransient: false }));

        const lookahead = screen.getByRole('slider', { name: 'Limiter lookahead' });
        fireEvent.keyDown(lookahead, { key: 'ArrowUp' });
        fireEvent.keyUp(lookahead, { key: 'ArrowUp' });
        expect(onPatchChange).toHaveBeenCalledWith(
            expect.objectContaining({ key: 'limLookahead', isTransient: false })
        );

        const release = screen.getByRole('slider', { name: 'Limiter release' });
        fireEvent.keyDown(release, { key: 'ArrowUp' });
        fireEvent.keyUp(release, { key: 'ArrowUp' });
        expect(onPatchChange).toHaveBeenCalledWith(expect.objectContaining({ key: 'limRelease', isTransient: false }));

        const ditherGroup = screen.getByRole('radiogroup', { name: 'Dither' });
        fireEvent.click(within(ditherGroup).getByRole('radio', { name: 'TPDF' }));
        expect(onPatchChange).toHaveBeenCalledWith({ key: 'ditherMode', value: 'tpdf', isTransient: false });

        fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Bits' })).getByRole('radio', { name: '24' }));
        expect(onPatchChange).toHaveBeenCalledWith({ key: 'ditherBits', value: 24, isTransient: false });
    });

    it('dims Limiting only, zeroes Reduction, and greys knob arcs on bypass while shrinking on alert', () => {
        const { container } = renderLimiterTab({
            patch: makePatch({ limBypassed: true }),
            limiterGrDb: -4.5,
            hasAlert: true,
        });

        expect(container.querySelector('.proof-tab-main')).toHaveClass('proof-tab-off');
        const limiterCol = screen.getByRole('region', { name: 'Limiter' });
        expect(within(limiterCol).getByText('0.0')).toBeInTheDocument();

        const ceiling = screen.getByRole('slider', { name: 'Limiter ceiling' });
        expect(ceiling.querySelector('[data-knob-well]')?.getAttribute('style')).toContain('var(--proof-quiet)');

        const limitingSvg = within(screen.getByRole('region', { name: 'Limiting' })).getByRole('img');
        expect(limitingSvg).toHaveAttribute('height', '308');
        expect(limitingSvg.querySelector('.proof-lim-ink')).toBeInTheDocument();

        const ditherSvg = within(screen.getByRole('region', { name: 'Dither result' })).getByRole('img');
        expect(ditherSvg.querySelector('.proof-lim-ink')).toBeNull();
    });
});
