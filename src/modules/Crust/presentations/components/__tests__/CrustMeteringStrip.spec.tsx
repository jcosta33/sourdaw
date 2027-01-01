import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { CrustMeteringStrip } from '../CrustMeteringStrip';

describe('CrustMeteringStrip', () => {
    it('should render', () => {
        render(
            <CrustMeteringStrip
                grDb={-2}
                outputDb={-6}
                lufsIntegrated={-12}
                lufsShortTerm={-11}
                lufsMomentary={-10}
                lra={4}
                truepeakMax={-1}
                truepeakExceeded={false}
                lufsTarget={-14}
                onResetTp={vi.fn()}
            />
        );
        expect(screen.getByText(/output/i)).toBeInTheDocument();
    });

    it('prints each loudness figure the meters hold, the held true peak apart from the live readings', () => {
        render(
            <CrustMeteringStrip
                grDb={-2.3}
                outputDb={-6}
                lufsIntegrated={-14.2}
                lufsShortTerm={-13.6}
                lufsMomentary={-12.1}
                lra={4.5}
                truepeakMax={-0.8}
                truepeakExceeded={false}
                lufsTarget={null}
                onResetTp={vi.fn()}
            />
        );

        expect(screen.getByLabelText('Integrated LUFS: -14.2')).toHaveTextContent('-14.2');
        expect(screen.getByLabelText('Short-term LUFS: -13.6')).toHaveTextContent('ST-13.6');
        expect(screen.getByLabelText('Momentary LUFS: -12.1')).toHaveTextContent('MOM-12.1');
        expect(screen.getByLabelText('Loudness range: 4.5 LU')).toHaveTextContent('LRA4.5 LU');
        expect(screen.getByLabelText('Gain reduction: 2.3 dB')).toBeVisible();
        expect(screen.getByText('TP max')).toBeVisible();
        expect(screen.getByText('-0.8')).toBeVisible();
    });
});
