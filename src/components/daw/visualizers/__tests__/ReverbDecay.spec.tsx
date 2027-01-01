import { render, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { ReverbDecay } from '../ReverbDecay';

type GetContext2d = (contextId: '2d', options?: CanvasRenderingContext2DSettings) => CanvasRenderingContext2D | null;

const spyOnGetContext = (ctx: CanvasRenderingContext2D): void => {
    const proto: { getContext: GetContext2d } = HTMLCanvasElement.prototype;
    vi.spyOn(proto, 'getContext').mockReturnValue(ctx);
};

const LIGHT_THEME_TOKENS = {
    '--color-bg-well': '#dfd9d0',
    '--color-bg-panelInset': '#d8d1c7',
    '--color-accent-lavender': '#5c4b8a',
    '--color-text-secondary': '#4c4540',
    '--color-meter-grid': 'rgba(40, 31, 24, 0.14)',
} as const;

const DARK_THEME_TOKENS = {
    '--color-bg-well': '#0e0c0b',
    '--color-bg-panelInset': '#070503',
    '--color-accent-lavender': '#a89bc4',
    '--color-text-secondary': '#a3a3a3',
    '--color-meter-grid': 'rgba(255, 255, 255, 0.08)',
} as const;

const applyTokens = (tokens: Record<string, string>): void => {
    resetResolvedTokenCache();
    for (const [name, value] of Object.entries(tokens)) {
        document.documentElement.style.setProperty(name, value);
    }
};

const clearTokens = (): void => {
    for (const name of Object.keys(LIGHT_THEME_TOKENS)) {
        document.documentElement.style.removeProperty(name);
    }
    document.documentElement.classList.remove('light', 'dark');
    resetResolvedTokenCache();
};

const defaultProps = {
    size: 0.5,
    decay: 1.2,
    damping: 0.3,
    predelay: 20,
    width: 200,
    height: 60,
};

const PAD_X = 6;
const PAD_TOP = 6;
const FOOTER_H = 14;
const PLOT_BOTTOM = PAD_TOP + (defaultProps.height - PAD_TOP - FOOTER_H);

describe('ReverbDecay', () => {
    afterEach(() => {
        clearTokens();
        vi.restoreAllMocks();
    });

    it('renders canvas with accessible label', () => {
        const { container } = render(<ReverbDecay {...defaultProps} />);
        const canvas = container.querySelector('canvas');
        expect(canvas).toBeInTheDocument();
        expect(canvas).toHaveAttribute('aria-label', 'Reverb decay envelope');
        expect(canvas).toHaveAttribute('role', 'img');
    });

    it('draws background, grid, envelope, and timing labels using resolved light theme tokens', () => {
        applyTokens(LIGHT_THEME_TOKENS);

        const ctx = document.createElement('canvas').getContext('2d')!;
        const addColorStopCalls: Array<[number, string]> = [];
        vi.spyOn(ctx, 'createLinearGradient').mockImplementation(() => {
            return {
                addColorStop: vi.fn((offset: number, color: string) => {
                    addColorStopCalls.push([offset, color]);
                }),
            };
        });

        const strokeStyles: Array<string | CanvasGradient | CanvasPattern> = [];
        vi.spyOn(ctx, 'stroke').mockImplementation(() => {
            strokeStyles.push(ctx.strokeStyle);
        });

        const fillTextCalls: Array<{
            text: string;
            x: number;
            y: number;
            font: string;
            fillStyle: string | CanvasGradient | CanvasPattern;
            textAlign: CanvasTextAlign;
        }> = [];
        vi.spyOn(ctx, 'fillText').mockImplementation((text: string, x: number, y: number) => {
            fillTextCalls.push({
                text,
                x,
                y,
                font: ctx.font,
                fillStyle: ctx.fillStyle,
                textAlign: ctx.textAlign,
            });
        });

        spyOnGetContext(ctx);

        render(<ReverbDecay {...defaultProps} />);

        expect(addColorStopCalls[0]).toEqual([0, '#dfd9d0']);
        expect(addColorStopCalls[1]).toEqual([1, '#d8d1c7']);

        expect(strokeStyles[0]).toBe('rgba(40, 31, 24, 0.14)');
        expect(strokeStyles).toContain('#5c4b8a');

        expect(fillTextCalls).toHaveLength(2);
        const [predelayLabel, decayLabel] = fillTextCalls;
        expect(predelayLabel).toMatchObject({
            text: '20ms',
            font: '500 11px monospace',
            fillStyle: '#4c4540',
            textAlign: 'left',
        });
        expect(decayLabel).toMatchObject({
            text: '1.2s',
            font: '500 11px monospace',
            fillStyle: '#4c4540',
            textAlign: 'right',
        });

        for (const label of fillTextCalls) {
            expect(label.y).toBeGreaterThan(PLOT_BOTTOM);
            expect(label.y).toBeLessThan(defaultProps.height);
            expect(label.x).toBeGreaterThanOrEqual(PAD_X);
            expect(label.x).toBeLessThanOrEqual(defaultProps.width - PAD_X);
        }
    });

    it('updates timing label text when predelay and decay change', () => {
        const ctx = document.createElement('canvas').getContext('2d')!;
        const texts: string[] = [];
        vi.spyOn(ctx, 'fillText').mockImplementation((text: string) => {
            texts.push(text);
        });
        spyOnGetContext(ctx);

        const { rerender } = render(<ReverbDecay {...defaultProps} predelay={10} decay={2.0} />);
        expect(texts).toEqual(['10ms', '2.0s']);

        texts.length = 0;
        rerender(<ReverbDecay {...defaultProps} predelay={29} decay={5.1} />);
        expect(texts).toEqual(['29ms', '5.1s']);
    });

    it('omits the predelay label when predelay is at most 1ms', () => {
        const ctx = document.createElement('canvas').getContext('2d')!;
        const texts: string[] = [];
        vi.spyOn(ctx, 'fillText').mockImplementation((text: string) => {
            texts.push(text);
        });
        spyOnGetContext(ctx);

        render(<ReverbDecay {...defaultProps} predelay={1} decay={2.4} />);
        expect(texts).toEqual(['2.4s']);
    });

    it('redraws with updated dark theme tokens and resets transform when the document theme class changes', async () => {
        applyTokens(LIGHT_THEME_TOKENS);
        document.documentElement.classList.add('light');

        const ctx = document.createElement('canvas').getContext('2d')!;
        const addColorStopCalls: Array<[number, string]> = [];
        vi.spyOn(ctx, 'createLinearGradient').mockImplementation(() => {
            return {
                addColorStop: vi.fn((offset: number, color: string) => {
                    addColorStopCalls.push([offset, color]);
                }),
            };
        });

        const fillTextCalls: Array<{ text: string; fillStyle: string | CanvasGradient | CanvasPattern }> = [];
        vi.spyOn(ctx, 'fillText').mockImplementation((text: string) => {
            fillTextCalls.push({ text, fillStyle: ctx.fillStyle });
        });

        const setTransformSpy = vi.spyOn(ctx, 'setTransform');
        const scaleSpy = vi.spyOn(ctx, 'scale');

        spyOnGetContext(ctx);

        render(<ReverbDecay {...defaultProps} />);
        expect(addColorStopCalls[0]).toEqual([0, '#dfd9d0']);
        expect(fillTextCalls).toEqual([
            { text: '20ms', fillStyle: '#4c4540' },
            { text: '1.2s', fillStyle: '#4c4540' },
        ]);
        expect(setTransformSpy).toHaveBeenCalledWith(1, 0, 0, 1, 0, 0);
        expect(scaleSpy).not.toHaveBeenCalled();

        addColorStopCalls.length = 0;
        fillTextCalls.length = 0;
        setTransformSpy.mockClear();

        applyTokens(DARK_THEME_TOKENS);
        document.documentElement.classList.remove('light');
        document.documentElement.classList.add('dark');

        await waitFor(() => {
            expect(addColorStopCalls[0]).toEqual([0, '#0e0c0b']);
            expect(addColorStopCalls[1]).toEqual([1, '#070503']);
            expect(fillTextCalls).toEqual([
                { text: '20ms', fillStyle: '#a3a3a3' },
                { text: '1.2s', fillStyle: '#a3a3a3' },
            ]);
            expect(setTransformSpy).toHaveBeenCalledWith(1, 0, 0, 1, 0, 0);
        });
    });
});
