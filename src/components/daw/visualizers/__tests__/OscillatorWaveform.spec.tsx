import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { OscillatorWaveform } from '../OscillatorWaveform';

type GetContext2d = (contextId: '2d', options?: CanvasRenderingContext2DSettings) => CanvasRenderingContext2D | null;

describe('OscillatorWaveform', () => {
    afterEach(() => {
        document.documentElement.style.removeProperty('--color-accent-cyan');
        document.documentElement.style.removeProperty('--color-accent-lavender');
        resetResolvedTokenCache();
        vi.restoreAllMocks();
    });

    it('should render canvas', () => {
        const { container } = render(<OscillatorWaveform waveform="sine" />);
        expect(container.querySelector('canvas')).toBeInTheDocument();
    });

    it('draws osc1 and osc2 waveforms with declared accent-cyan and accent-lavender tokens', () => {
        resetResolvedTokenCache();
        document.documentElement.style.setProperty('--color-accent-cyan', '#123456');
        document.documentElement.style.setProperty('--color-accent-lavender', '#654321');

        const ctx = document.createElement('canvas').getContext('2d')!;
        const strokeStyles: Array<string | CanvasGradient | CanvasPattern> = [];
        vi.spyOn(ctx, 'stroke').mockImplementation(() => {
            strokeStyles.push(ctx.strokeStyle);
        });
        const proto: { getContext: GetContext2d } = HTMLCanvasElement.prototype;
        vi.spyOn(proto, 'getContext').mockReturnValue(ctx);

        render(<OscillatorWaveform waveform="sine" osc2Waveform="square" osc2Mix={0.5} />);

        expect(strokeStyles).toContain('#123456');
        expect(strokeStyles.some((style) => typeof style === 'string' && style.startsWith('#654321'))).toBe(true);
    });
});
