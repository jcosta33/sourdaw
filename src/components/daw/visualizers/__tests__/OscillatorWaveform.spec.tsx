import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { OscillatorWaveform } from '../OscillatorWaveform';

type GetContext2d = (contextId: '2d', options?: CanvasRenderingContext2DSettings) => CanvasRenderingContext2D | null;

describe('OscillatorWaveform', () => {
    let styleEl: HTMLStyleElement | null = null;

    afterEach(() => {
        styleEl?.remove();
        styleEl = null;
        document.documentElement.classList.remove('light');
        resetResolvedTokenCache();
        vi.restoreAllMocks();
    });

    it('should render canvas', () => {
        const { container } = render(<OscillatorWaveform waveform="sine" />);
        expect(container.querySelector('canvas')).toBeInTheDocument();
    });

    it('resolves dark-surface accent-cyan and accent-lavender tokens on canvas even in light theme', () => {
        styleEl = document.createElement('style');
        styleEl.textContent = [
            ':root.light { --color-accent-cyan: #084f52; --color-accent-lavender: #4d3c65; }',
            "[data-surface-theme='dark'] { --color-accent-cyan: #123456; --color-accent-lavender: #654321; }",
        ].join(' ');
        document.head.append(styleEl);
        document.documentElement.classList.add('light');
        resetResolvedTokenCache();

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
        expect(strokeStyles).not.toContain('#084f52');
        expect(strokeStyles.some((style) => typeof style === 'string' && style.startsWith('#4d3c65'))).toBe(false);
    });
});
