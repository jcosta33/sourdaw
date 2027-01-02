import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { CompressorCurve } from '../CompressorCurve';
import { DistortionCurve } from '../DistortionCurve';

type GetContext2d = (contextId: '2d', options?: CanvasRenderingContext2DSettings) => CanvasRenderingContext2D | null;

describe('transfer curve theme', () => {
    let styleEl: HTMLStyleElement | null = null;

    afterEach(() => {
        styleEl?.remove();
        document.documentElement.classList.remove('light');
        resetResolvedTokenCache();
        vi.restoreAllMocks();
    });

    it.each([
        { name: 'compressor', drawing: <CompressorCurve threshold={-20} ratio={4} knee={6} makeup={0} /> },
        { name: 'distortion', drawing: <DistortionCurve drive={40} tone={2000} mix={1} /> },
    ])('paints the $name curve with the dark-surface accent in light theme', ({ drawing }) => {
        styleEl = document.createElement('style');
        styleEl.textContent = [
            ':root.light { --color-accent-peach: #084f52; }',
            "[data-surface-theme='dark'] { --color-accent-peach: #123456; }",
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

        render(drawing);

        expect(strokeStyles).toContain('#123456');
        expect(strokeStyles).not.toContain('#084f52');
    });
});
