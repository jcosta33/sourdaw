import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import {
    ProofDynMiniScreen,
    ProofExciterMiniScreen,
    ProofImagerMiniScreen,
    ProofLimiterMiniScreen,
} from '../ProofChainStageScreens';

describe('ProofChainStageScreens', () => {
    it('shows 0.0 for all four Dynamics bands when bypassed even with frozen dynGr values', () => {
        const { rerender } = render(
            <ProofDynMiniScreen dynGr={[-5.2, -3.6, -2.1, -0.9]} crossoverFreqs={[120, 1000, 8000]} bypassed={false} />
        );

        expect(screen.getByText('5.2')).toBeInTheDocument();
        expect(screen.getByText('3.6')).toBeInTheDocument();
        expect(screen.getByText('2.1')).toBeInTheDocument();
        expect(screen.getByText('0.9')).toBeInTheDocument();

        rerender(<ProofDynMiniScreen dynGr={[-5.2, -3.6, -2.1, -0.9]} crossoverFreqs={[120, 1000, 8000]} bypassed />);

        expect(screen.getAllByText('0.0')).toHaveLength(4);
        expect(screen.queryByText('5.2')).not.toBeInTheDocument();
    });

    it('keeps Sub drawn as a center line while auto mono bass is on and renders live correlation', () => {
        const { container, rerender } = render(
            <ProofImagerMiniScreen bandWidth={[1.4, 0.8, 1.0, 1.3]} autoMonoBass correlation={0.86} />
        );

        expect(screen.getByText('+0.86')).toBeInTheDocument();
        // Sub sits at y=74 with cx=100; while autoMonoBass is true, radius is 0.
        expect(container.querySelector('path[d="M100 74v13M100 74v13"]')).not.toBeNull();

        rerender(<ProofImagerMiniScreen bandWidth={[1.4, 0.8, 1.0, 1.3]} autoMonoBass={false} correlation={-0.25} />);
        expect(screen.getByText('−0.25')).toBeInTheDocument();
        expect(container.querySelector('path[d="M100 74v13M100 74v13"]')).toBeNull();
    });

    it('names active Exciter bands in tooltip and aria-label', () => {
        const { container, rerender } = render(
            <ProofExciterMiniScreen
                excBands={[
                    { type: 0, drive: 0.3, blend: 0.4, enabled: true },
                    { type: 0, drive: 0.2, blend: 0.3, enabled: true },
                    { type: 0, drive: 0.15, blend: 0.2, enabled: false },
                    { type: 3, drive: 0.1, blend: 0.2, enabled: true },
                ]}
            />
        );

        const expectedActive = 'Harmonics added by Sub, Low-Mid, High';
        expect(screen.getByRole('img', { name: expectedActive })).toBeInTheDocument();
        expect(container.querySelector('svg title')?.textContent).toBe(expectedActive);

        rerender(
            <ProofExciterMiniScreen
                excBands={[
                    { type: 0, drive: 0.3, blend: 0.4, enabled: false },
                    { type: 0, drive: 0.2, blend: 0.3, enabled: false },
                    { type: 0, drive: 0.15, blend: 0.2, enabled: false },
                    { type: 3, drive: 0.1, blend: 0.2, enabled: false },
                ]}
            />
        );

        const expectedOff = 'Harmonics added: all bands off';
        expect(screen.getByRole('img', { name: expectedOff })).toBeInTheDocument();
        expect(container.querySelector('svg title')?.textContent).toBe(expectedOff);
    });

    it('shows 0.0 dB limiter reduction when bypassed and amber overshoot bars only above ceiling', () => {
        const { container, rerender } = render(
            <ProofLimiterMiniScreen
                ceiling={-1}
                limiterGrDb={-2.2}
                before={{ peakL: 1.2, peakR: -2.0 }}
                after={{ peakL: -1.0, peakR: -1.2 }}
                bypassed={false}
            />
        );

        expect(screen.getByText('2.2 dB')).toBeInTheDocument();
        // Only Before L (+1.2 dB) exceeds ceiling (-1 dB), producing one amber overshoot path.
        expect(container.querySelectorAll('path[fill="var(--proof-over)"]')).toHaveLength(1);

        rerender(
            <ProofLimiterMiniScreen
                ceiling={-1}
                limiterGrDb={-2.2}
                before={{ peakL: 1.2, peakR: -2.0 }}
                after={{ peakL: -1.0, peakR: -1.2 }}
                bypassed
            />
        );

        expect(screen.getByText('0.0 dB')).toBeInTheDocument();
        expect(screen.queryByText('2.2 dB')).not.toBeInTheDocument();
    });
});
