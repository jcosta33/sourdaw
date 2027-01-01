import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { parseStylesheet } from '#/styles/testing/mainStylesheetRules';
import { readStylesheet } from '#/styles/testing/readStylesheet';
import { contrastRatio, readThemeToken } from '#/styles/testing/themeTokens';

import { lufsToPlotY } from '../../helpers/proofChainLoudnessMath';
import { ProofChainLoudnessDisplay, type ProofChainLoudnessDisplayProps } from '../ProofChainLoudnessDisplay';

function renderDisplay(overrides: Partial<ProofChainLoudnessDisplayProps> = {}) {
    const onSelectTarget = vi.fn<ProofChainLoudnessDisplayProps['onSelectTarget']>();
    const onResetLoudness = vi.fn<ProofChainLoudnessDisplayProps['onResetLoudness']>();

    const props: ProofChainLoudnessDisplayProps = {
        samples: [-18, -16, -13],
        target: 'streaming',
        targetLufs: -14,
        integratedLufs: -13.2,
        shortTermLufs: -12.1,
        lra: 5.4,
        alertText: null,
        onSelectTarget,
        onResetLoudness,
        ...overrides,
    };

    const result = render(<ProofChainLoudnessDisplay {...props} />);
    return { ...result, onSelectTarget, onResetLoudness };
}

describe('ProofChainLoudnessDisplay', () => {
    it('renders all 5 target rows in exact order with LUFS values', () => {
        renderDisplay();

        const radiogroup = screen.getByRole('radiogroup', { name: 'Target' });
        const radios = within(radiogroup).getAllByRole('radio');

        expect(radios).toHaveLength(5);
        expect(radios.map((radio) => radio.textContent)).toEqual([
            'Club / DJ−6',
            'CD−9',
            'Streaming−14',
            'Podcast−16',
            'Broadcast−23',
        ]);
        expect(radios[2]).toHaveAttribute('aria-checked', 'true');
    });

    it('selects another target and re-applies the active target on click', () => {
        const { onSelectTarget } = renderDisplay({ target: 'streaming', targetLufs: -14 });
        const radiogroup = screen.getByRole('radiogroup', { name: 'Target' });

        fireEvent.click(within(radiogroup).getByRole('radio', { name: /^Broadcast/ }));
        fireEvent.click(within(radiogroup).getByRole('radio', { name: /^Streaming/ }));

        expect(onSelectTarget).toHaveBeenNthCalledWith(1, 'broadcast');
        expect(onSelectTarget).toHaveBeenNthCalledWith(2, 'streaming');
        expect(screen.queryByRole('button', { name: 'Apply target' })).not.toBeInTheDocument();
    });

    it('navigates the target radiogroup with ArrowDown, ArrowUp, Home, and End', () => {
        const { onSelectTarget } = renderDisplay({ target: 'streaming', targetLufs: -14 });
        const radios = within(screen.getByRole('radiogroup', { name: 'Target' })).getAllByRole('radio');
        const [club, , streaming, podcast, broadcast] = radios;
        if (!club || !streaming || !podcast || !broadcast) {
            throw new Error('Expected 5 target radios');
        }

        streaming.focus();
        fireEvent.keyDown(streaming, { key: 'ArrowDown' });
        expect(podcast).toHaveFocus();
        expect(onSelectTarget).toHaveBeenLastCalledWith('podcast');

        fireEvent.keyDown(podcast, { key: 'End' });
        expect(broadcast).toHaveFocus();
        expect(onSelectTarget).toHaveBeenLastCalledWith('broadcast');

        fireEvent.keyDown(broadcast, { key: 'ArrowDown' });
        expect(club).toHaveFocus();
        expect(onSelectTarget).toHaveBeenLastCalledWith('club');

        fireEvent.keyDown(club, { key: 'ArrowUp' });
        expect(broadcast).toHaveFocus();
        expect(onSelectTarget).toHaveBeenLastCalledWith('broadcast');

        fireEvent.keyDown(broadcast, { key: 'Home' });
        expect(club).toHaveFocus();
        expect(onSelectTarget).toHaveBeenLastCalledWith('club');
    });

    it('renders Custom heading and unchecks all rows when target is custom', () => {
        const { container } = renderDisplay({ target: 'custom', targetLufs: -18 });
        const loudness = screen.getByRole('region', { name: 'Loudness' });
        const radios = within(within(loudness).getByRole('radiogroup', { name: 'Target' })).getAllByRole('radio');

        for (const radio of radios) {
            expect(radio).toHaveAttribute('aria-checked', 'false');
        }
        expect(within(loudness).getByText('Custom')).toBeVisible();
        expect(within(loudness).getByText('−18 LUFS')).toBeVisible();

        const expectedY = Math.round(lufsToPlotY(-18)) + 0.5;
        const targetLine = container.querySelector(`path[d="M32 ${expectedY}H786"]`);
        expect(targetLine).not.toBeNull();
    });

    it('wires Reset loudness button with its tooltip', () => {
        const { onResetLoudness } = renderDisplay();
        const button = screen.getByRole('button', { name: 'Reset loudness' });

        expect(button).toHaveAttribute('title', 'Reset integrated loudness, true peak and loudness range');
        fireEvent.click(button);
        expect(onResetLoudness).toHaveBeenCalledOnce();
    });

    it('shows −∞ and hides the integrated triangle and delta when no integrated reading exists', () => {
        renderDisplay({ integratedLufs: -100, shortTermLufs: -100, lra: 0, alertText: null });
        const whole = screen.getByRole('region', { name: 'Whole song' });

        expect(within(whole).getByLabelText('Integrated loudness')).toHaveTextContent('−∞LUFS');
        expect(screen.queryByTestId('integrated-marker')).not.toBeInTheDocument();
        expect(within(whole).queryByRole('alert')).not.toBeInTheDocument();
        expect(within(whole).queryByText(/LU (?:above|below) target/)).not.toBeInTheDocument();
    });

    it('shows the delta line and integrated triangle when within 1 LU of target', () => {
        const { rerender } = renderDisplay({ integratedLufs: -13.2, targetLufs: -14, alertText: null });

        expect(screen.getByTestId('integrated-marker')).toBeInTheDocument();
        expect(screen.getByText('0.8 LU above target')).toBeVisible();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();

        rerender(
            <ProofChainLoudnessDisplay
                samples={[-18]}
                target="streaming"
                targetLufs={-14}
                integratedLufs={-14.5}
                shortTermLufs={-12.1}
                lra={5.4}
                alertText={null}
                onSelectTarget={vi.fn()}
                onResetLoudness={vi.fn()}
            />
        );
        expect(screen.getByText('0.5 LU below target')).toBeVisible();
    });

    it('shows longest alert text, short-term readout, and loudness range', () => {
        const longestAlert =
            'Your master at -3.4 LUFS is 2.6 dB above your Club / DJ target, which no platform normalizes. Streaming platforms would still turn it down by 10.6 dB. Consider targeting -6 LUFS.';
        renderDisplay({
            target: 'club',
            targetLufs: -6,
            integratedLufs: -3.4,
            shortTermLufs: -12.1,
            lra: 5.4,
            alertText: longestAlert,
        });

        const whole = screen.getByRole('region', { name: 'Whole song' });
        const alert = within(whole).getByRole('alert');
        expect(alert).toHaveTextContent(longestAlert);
        expect(whole).toHaveClass('proof-whole-has-alert');
        expect(within(whole).getByText('−12.1 LUFS')).toBeVisible();
        expect(within(whole).getByText('5.4 LU')).toBeVisible();
    });

    it('keeps unchosen target labels at >= 4.5:1 contrast on the screen in dark and light themes', () => {
        const rules = parseStylesheet(readStylesheet('src/styles/main/proof.css'));
        const darkRow = rules
            .find((rule) => rule.selector === '.proof-loudness-top')
            ?.declarations.find((declaration) => declaration.property === '--proof-row')?.value;
        const lightRow = rules
            .find((rule) => rule.selector === ':root.light .proof-loudness-top')
            ?.declarations.find((declaration) => declaration.property === '--proof-row')?.value;

        expect(darkRow).toBe('#88837d');
        expect(lightRow).toBe('#4d4640');

        const darkScreen = readThemeToken('dark', '--color-screen');
        const lightScreen = readThemeToken('light', '--color-screen');
        expect(darkScreen).toBe('#040303');
        expect(lightScreen).toBe('#c9c4bd');

        expect(contrastRatio(darkRow ?? '', darkScreen)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(lightRow ?? '', lightScreen)).toBeGreaterThanOrEqual(4.5);
    });
});
