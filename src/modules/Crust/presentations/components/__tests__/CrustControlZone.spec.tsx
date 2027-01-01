import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { CrustControlZone } from '../CrustControlZone';
import { CrustLimiterModeControls } from '../CrustLimiterModeControls';

describe('CrustControlZone', () => {
    it('offers limiter controls at a saved Play tier', () => {
        render(
            <CrustControlZone
                patch={DEFAULT_CRUST_PATCH}
                setParam={vi.fn()}
                lufsIntegrated={-14}
                lufsShortTerm={-14}
                lufsMomentary={-14}
                lra={4}
                truepeakMax={-1}
                grDb={0}
            />
        );

        expect(screen.getByRole('combobox', { name: 'Crust section' })).toHaveValue('Limiter');
        expect(screen.getByRole('switch', { name: /attack auto/i })).toBeInTheDocument();
        expect(screen.getByRole('switch', { name: /release auto/i })).toBeInTheDocument();
    });

    it('shows literal Lookahead values at zero and fractional milliseconds', () => {
        const props = {
            setParam: vi.fn(),
            lufsIntegrated: -14,
            lufsShortTerm: -14,
            lufsMomentary: -14,
            lra: 4,
            truepeakMax: -1,
            grDb: 0,
        };
        const { rerender } = render(<CrustControlZone {...props} patch={{ ...DEFAULT_CRUST_PATCH, lookahead: 0 }} />);

        expect(screen.getByText('0 ms')).toBeInTheDocument();
        rerender(<CrustControlZone {...props} patch={{ ...DEFAULT_CRUST_PATCH, lookahead: 0.1 }} />);
        expect(screen.getByText('0.1 ms')).toBeInTheDocument();
    });

    it('shows manual timing values and preserves Auto labels', () => {
        const props = {
            setParam: vi.fn(),
            lufsIntegrated: -14,
            lufsShortTerm: -14,
            lufsMomentary: -14,
            lra: 4,
            truepeakMax: -1,
            grDb: 0,
        };
        const patch = { ...DEFAULT_CRUST_PATCH, attack: 0.5, attackAuto: false, release: 100, releaseAuto: false };
        const { rerender } = render(<CrustControlZone {...props} patch={patch} />);
        const attack = screen.getByRole('slider', { name: 'Attack' });
        const release = screen.getByRole('slider', { name: 'Release' });
        const attackControl = attack.parentElement;
        const releaseControl = release.parentElement;
        if (!attackControl || !releaseControl) {
            throw new Error('Timing control container missing');
        }

        expect(attack).toHaveAttribute('aria-valuenow', '0.5');
        expect(within(attackControl).getByText('0.5 ms')).toBeVisible();
        expect(within(releaseControl).getByText('100 ms')).toBeVisible();

        rerender(<CrustControlZone {...props} patch={{ ...patch, attack: 0 }} />);
        expect(within(attackControl).getByText('0 ms')).toBeVisible();
        rerender(<CrustControlZone {...props} patch={{ ...patch, attack: 10 }} />);
        expect(within(attackControl).getByText('10 ms')).toBeVisible();
        rerender(<CrustControlZone {...props} patch={{ ...patch, attackAuto: true, releaseAuto: true }} />);
        expect(within(attackControl).getByText('Auto', { exact: true })).toBeVisible();
        expect(within(releaseControl).getByText('Auto', { exact: true })).toBeVisible();
    });

    it('shows the effective attack without changing the requested control or its write', () => {
        const setParam = vi.fn<(key: keyof CrustPatch, value: unknown) => void>();
        const patch = { ...DEFAULT_CRUST_PATCH, attack: 50, attackAuto: false, lookahead: 2, truePeak: true };
        const props = {
            setParam,
            sampleRate: 48000,
            lufsIntegrated: -14,
            lufsShortTerm: -14,
            lufsMomentary: -14,
            lra: 4,
            truepeakMax: -1,
            grDb: 0,
        };
        const { rerender } = render(<CrustControlZone {...props} patch={patch} />);
        const attack = screen.getByRole('slider', { name: 'Attack' });
        const control = attack.parentElement;
        if (!control) {
            throw new Error('Attack control container missing');
        }

        expect(attack).toHaveAttribute('aria-valuenow', '50');
        expect(within(control).getByText('50 ms')).toBeVisible();
        expect(within(control).getByText('Effective 1.9 ms')).toBeVisible();
        expect(setParam).not.toHaveBeenCalled();

        rerender(<CrustControlZone {...props} patch={{ ...patch, lookahead: 10, attack: 0.5 }} />);
        expect(within(control).getByText('0.5 ms')).toBeVisible();
        expect(within(control).queryByText(/Effective/)).toBeNull();

        rerender(<CrustControlZone {...props} patch={{ ...patch, attackAuto: true }} />);
        expect(within(control).getByText('Auto', { exact: true })).toBeVisible();
        expect(within(control).queryByText(/Effective/)).toBeNull();
    });

    // The per-key `setParam` typing is a compile-time guarantee with no runtime
    // manifestation; this test pins only the runtime wiring — that each pill
    // forwards the correctly-typed value to `setParam`.
    it('forwards the algorithm id to setParam when a pill is clicked', () => {
        const setParam = vi.fn<(key: keyof CrustPatch, value: unknown) => void>();
        render(<CrustLimiterModeControls patch={DEFAULT_CRUST_PATCH} setParam={setParam} />);

        const algorithm = within(screen.getByRole('group', { name: 'Limiter algorithm' }));
        expect(algorithm.getByText('Algorithm')).toBeVisible();
        expect(algorithm.getByText('Clean ceiling, no color')).toBeInTheDocument();
        expect(algorithm.getByRole('button', { name: 'Transparent' })).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(screen.getByText('Punchy'));
        expect(setParam).toHaveBeenCalledTimes(1);
        expect(setParam).toHaveBeenCalledWith('algorithm', 'punchy');
    });

    // Attack "auto" and a literal 0 ms must be independent. Toggling Auto off
    // writes only `attackAuto`, leaving `attack` untouched, so the
    // `attack=0, attackAuto=false` state must remain reachable; writing `attack`
    // alongside this toggle would be a regression.
    it('toggles attackAuto without touching the attack value', () => {
        const setParam = vi.fn<(key: keyof CrustPatch, value: unknown) => void>();
        const patch: CrustPatch = { ...DEFAULT_CRUST_PATCH, attack: 0, attackAuto: true };
        render(
            <CrustControlZone
                patch={patch}
                setParam={setParam}
                lufsIntegrated={-14}
                lufsShortTerm={-14}
                lufsMomentary={-14}
                lra={4}
                truepeakMax={-1}
                grDb={0}
            />
        );

        fireEvent.click(screen.getByRole('switch', { name: /attack auto/i }));

        expect(setParam).toHaveBeenCalledTimes(1);
        expect(setParam).toHaveBeenCalledWith('attackAuto', false);
        expect(setParam).not.toHaveBeenCalledWith('attack', expect.anything());
    });

    it('shows the effective automatic release at zero without changing the stored toggle', () => {
        const props = {
            setParam: vi.fn(),
            lufsIntegrated: -14,
            lufsShortTerm: -14,
            lufsMomentary: -14,
            lra: 4,
            truepeakMax: -1,
            grDb: 0,
        };
        const patch = { ...DEFAULT_CRUST_PATCH, release: 0, releaseAuto: false };
        const { rerender } = render(<CrustControlZone {...props} patch={patch} />);
        const release = screen.getByRole('slider', { name: 'Release' });
        const control = release.parentElement;
        if (!control) {
            throw new Error('Release control container missing');
        }

        expect(release).toHaveAttribute('aria-valuenow', '0');
        expect(within(control).getByText('Auto (0 ms)')).toBeVisible();
        expect(screen.getByRole('switch', { name: /release auto/i })).toHaveAttribute('aria-checked', 'false');
        expect(props.setParam).not.toHaveBeenCalled();

        rerender(<CrustControlZone {...props} patch={{ ...patch, release: 100 }} />);
        expect(within(control).getByText('100 ms')).toBeVisible();
        rerender(<CrustControlZone {...props} patch={{ ...patch, releaseAuto: true }} />);
        expect(within(control).getByText('Auto', { exact: true })).toBeVisible();
    });

    it('toggles releaseAuto without touching the release value', () => {
        const setParam = vi.fn<(key: keyof CrustPatch, value: unknown) => void>();
        const patch: CrustPatch = { ...DEFAULT_CRUST_PATCH, release: 0, releaseAuto: true };
        render(
            <CrustControlZone
                patch={patch}
                setParam={setParam}
                lufsIntegrated={-14}
                lufsShortTerm={-14}
                lufsMomentary={-14}
                lra={4}
                truepeakMax={-1}
                grDb={0}
            />
        );

        fireEvent.click(screen.getByRole('switch', { name: /release auto/i }));

        expect(setParam).toHaveBeenCalledTimes(1);
        expect(setParam).toHaveBeenCalledWith('releaseAuto', false);
        expect(setParam).not.toHaveBeenCalledWith('release', expect.anything());
    });
});
