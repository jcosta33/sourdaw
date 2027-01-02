import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ProofTabFooterStrip, type ProofTabFooterStripProps } from '../ProofTabFooterStrip';

function renderStrip(overrides: Partial<ProofTabFooterStripProps> = {}) {
    const onSelectTarget = vi.fn<ProofTabFooterStripProps['onSelectTarget']>();
    const onResetLoudness = vi.fn<ProofTabFooterStripProps['onResetLoudness']>();

    const props: ProofTabFooterStripProps = {
        inputLufs: -19.4,
        outputLufs: -12.2,
        truePeakDb: -1.0,
        integratedLufs: -13.2,
        shortTermLufs: -12.1,
        lra: 5.4,
        correlation: 0.86,
        reductionDb: 2.2,
        target: 'streaming',
        targetLufs: -14,
        alertText: null,
        onSelectTarget,
        onResetLoudness,
        ...overrides,
    };

    const result = render(<ProofTabFooterStrip {...props} />);
    return { ...result, onSelectTarget, onResetLoudness };
}

describe('ProofTabFooterStrip', () => {
    it('renders all 8 readings with Unicode minus signs and exact units', () => {
        renderStrip();
        const footer = screen.getByRole('contentinfo', { name: 'Readings' });

        expect(footer).toHaveTextContent('Input−19.4 LUFS');
        expect(footer).toHaveTextContent('Output−12.2 LUFS');
        expect(footer).toHaveTextContent('True peak−1.0 dBTP');
        expect(footer).toHaveTextContent('Integrated−13.2 LUFS');
        expect(footer).toHaveTextContent('Short-term−12.1 LUFS');
        expect(footer).toHaveTextContent('Range5.4 LU');
        expect(footer).toHaveTextContent('Correlation+0.86');
        expect(footer).toHaveTextContent('Reduction2.2 dB');
    });

    it('renders −∞ when input or output levels are at or below -100', () => {
        renderStrip({ inputLufs: -100, outputLufs: -100, integratedLufs: -100, correlation: -0.12 });
        const footer = screen.getByRole('contentinfo', { name: 'Readings' });

        expect(footer).toHaveTextContent('Input−∞ LUFS');
        expect(footer).toHaveTextContent('Output−∞ LUFS');
        expect(footer).toHaveTextContent('Integrated−∞ LUFS');
        expect(footer).toHaveTextContent('Correlation−0.12');
    });

    it('applies danger styling to True peak only above -1 dBTP', () => {
        const { rerender } = renderStrip({ truePeakDb: -1.0 });
        expect(screen.getByText('−1.0 dBTP')).not.toHaveClass('proof-strip-danger');

        rerender(
            <ProofTabFooterStrip
                inputLufs={-19.4}
                outputLufs={-12.2}
                truePeakDb={-0.6}
                integratedLufs={-13.2}
                shortTermLufs={-12.1}
                lra={5.4}
                correlation={0.86}
                reductionDb={2.2}
                target="streaming"
                targetLufs={-14}
                alertText={null}
                onSelectTarget={vi.fn()}
                onResetLoudness={vi.fn()}
            />
        );
        expect(screen.getByText('−0.6 dBTP')).toHaveClass('proof-strip-danger');
    });

    it('shows and hides the 28px loudness warning alert line', () => {
        const { rerender } = renderStrip({ alertText: null });
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();

        const warning =
            'Your master at -11.2 LUFS will be turned down by 2.8 dB on streaming platforms. ' +
            'Consider targeting -14 LUFS.';
        rerender(
            <ProofTabFooterStrip
                inputLufs={-19.4}
                outputLufs={-12.2}
                truePeakDb={-1.0}
                integratedLufs={-11.2}
                shortTermLufs={-12.1}
                lra={5.4}
                correlation={0.86}
                reductionDb={2.2}
                target="streaming"
                targetLufs={-14}
                alertText={warning}
                onSelectTarget={vi.fn()}
                onResetLoudness={vi.fn()}
            />
        );
        const alert = screen.getByRole('alert');
        expect(alert).toHaveClass('proof-warn');
        expect(alert).toHaveTextContent(warning);
    });

    it('opens Integrated popover, applies targets, and triggers Reset loudness', () => {
        const { onSelectTarget, onResetLoudness } = renderStrip({ target: 'streaming', targetLufs: -14 });
        const trigger = screen.getByRole('button', { name: 'Integrated, target and reset' });
        expect(trigger).toHaveAttribute('aria-haspopup', 'menu');

        fireEvent.click(trigger);
        const popover = screen.getByRole('dialog', { name: 'Integrated, target and reset' });
        const radios = within(within(popover).getByRole('radiogroup', { name: 'Target' })).getAllByRole('radio');
        expect(radios.map((radio) => radio.textContent)).toEqual([
            'Club / DJ−6',
            'CD−9',
            'Streaming−14',
            'Podcast−16',
            'Broadcast−23',
        ]);
        expect(radios[2]).toHaveAttribute('aria-checked', 'true');

        const streamingRadio = radios[2];
        if (!streamingRadio) {
            throw new TypeError('Expected Streaming radio button');
        }
        fireEvent.click(streamingRadio);
        expect(onSelectTarget).toHaveBeenCalledWith('streaming');
        expect(screen.queryByRole('dialog', { name: 'Integrated, target and reset' })).not.toBeInTheDocument();

        fireEvent.click(trigger);
        const resetButton = screen.getByRole('button', { name: 'Reset loudness' });
        expect(resetButton).toHaveAttribute('title', 'Resets Integrated, Peak and LRA');
        fireEvent.click(resetButton);
        expect(onResetLoudness).toHaveBeenCalledOnce();
        expect(screen.queryByRole('dialog', { name: 'Integrated, target and reset' })).not.toBeInTheDocument();
    });

    it('shows Custom readout with no target radio checked when target is custom', () => {
        renderStrip({ target: 'custom', targetLufs: -18 });
        fireEvent.click(screen.getByRole('button', { name: 'Integrated, target and reset' }));

        const popover = screen.getByRole('dialog', { name: 'Integrated, target and reset' });
        const radios = within(popover).getAllByRole('radio');
        for (const radio of radios) {
            expect(radio).toHaveAttribute('aria-checked', 'false');
        }
        expect(within(popover).getByText('Custom')).toBeVisible();
        expect(within(popover).getByText('−18 LUFS')).toBeVisible();
    });
});
