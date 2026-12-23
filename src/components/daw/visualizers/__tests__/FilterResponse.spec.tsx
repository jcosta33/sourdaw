import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { FilterResponse } from '../FilterResponse';

type GetContext2d = (contextId: '2d', options?: CanvasRenderingContext2DSettings) => CanvasRenderingContext2D | null;

const spyOnGetContext = (ctx: CanvasRenderingContext2D): void => {
    const proto: { getContext: GetContext2d } = HTMLCanvasElement.prototype;
    vi.spyOn(proto, 'getContext').mockReturnValue(ctx);
};

const LIGHT_THEME_TOKENS = {
    '--color-bg-well': '#dfd9d0',
    '--color-bg-panelInset': '#d8d1c7',
    '--color-accent-cyan': '#0f343a',
    '--color-text-secondary': '#4c4540',
    '--color-text-primary': '#1e1916',
    '--color-meter-grid': 'rgba(40, 31, 24, 0.14)',
    '--color-meter-peakHold': 'rgba(40, 31, 24, 0.45)',
} as const;

const DARK_THEME_TOKENS = {
    '--color-bg-well': '#0e0c0b',
    '--color-bg-panelInset': '#070503',
    '--color-accent-cyan': '#7fb8c4',
    '--color-text-secondary': '#a3a3a3',
    '--color-text-primary': '#eaeaea',
    '--color-meter-grid': 'rgba(255, 255, 255, 0.08)',
    '--color-meter-peakHold': 'rgba(255, 255, 255, 0.4)',
} as const;

const tokensToCss = (tokens: Record<string, string>): string =>
    Object.entries(tokens)
        .map(([name, value]) => `${name}: ${value};`)
        .join(' ');

const installThemeStylesheet = (): HTMLStyleElement => {
    const styleEl = document.createElement('style');
    styleEl.textContent = `:root.light { ${tokensToCss(LIGHT_THEME_TOKENS)} } :root.dark { ${tokensToCss(DARK_THEME_TOKENS)} }`;
    document.head.append(styleEl);
    return styleEl;
};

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

const installPointerCaptureMock = (canvas: HTMLCanvasElement): void => {
    Object.defineProperty(canvas, 'setPointerCapture', { configurable: true, value: vi.fn() });
    Object.defineProperty(canvas, 'releasePointerCapture', { configurable: true, value: vi.fn() });
};

describe('FilterResponse', () => {
    afterEach(() => {
        clearTokens();
        vi.restoreAllMocks();
    });

    it('should render canvas', () => {
        const { container } = render(<FilterResponse cutoff={1000} resonance={0.7} filterType={0} />);
        expect(container.querySelector('canvas')).toBeInTheDocument();
    });

    it('changes cutoff and resonance while dragging and stops after release', () => {
        const onParamChange = vi.fn();
        render(<FilterResponse cutoff={1000} resonance={0.7} filterType={0} onParamChange={onParamChange} />);
        const canvas = screen.getByRole('img', {
            name: 'Filter frequency response — drag to adjust cutoff and resonance',
        });

        fireEvent.pointerDown(canvas, { pointerId: 1 });
        fireEvent.pointerMove(canvas, { clientX: 100, clientY: 20, pointerId: 1 });
        expect(onParamChange.mock.calls).toEqual([
            ['filterCutoff', 632],
            ['filterResonance', 15],
        ]);

        fireEvent.pointerUp(canvas, { pointerId: 1 });
        fireEvent.pointerMove(canvas, { clientX: 50, clientY: 60, pointerId: 1 });
        expect(onParamChange).toHaveBeenCalledTimes(2);
    });

    it('uses resolved theme tokens and full frequency labels at wide width', () => {
        applyTokens(LIGHT_THEME_TOKENS);

        const ctx = document.createElement('canvas').getContext('2d')!;
        const addColorStopCalls: Array<[number, string]> = [];
        vi.spyOn(ctx, 'createLinearGradient').mockImplementation(() => ({
            addColorStop: vi.fn((offset: number, color: string) => {
                addColorStopCalls.push([offset, color]);
            }),
        }));

        const textStyles: Array<{ text: string; fillStyle: string | CanvasGradient | CanvasPattern }> = [];
        vi.spyOn(ctx, 'fillText').mockImplementation((text: string) => {
            textStyles.push({ text, fillStyle: ctx.fillStyle });
        });

        const strokeStyles: Array<string | CanvasGradient | CanvasPattern> = [];
        vi.spyOn(ctx, 'stroke').mockImplementation(() => {
            strokeStyles.push(ctx.strokeStyle);
        });

        spyOnGetContext(ctx);

        render(
            <FilterResponse
                cutoff={1000}
                resonance={0.7}
                filterType={0}
                width={320}
                height={120}
                onParamChange={vi.fn()}
            />
        );

        expect(addColorStopCalls[0]).toEqual([0, '#dfd9d0']);
        expect(addColorStopCalls[1]).toEqual([1, '#d8d1c7']);
        expect(addColorStopCalls.some(([, color]) => color === '#060608')).toBe(false);

        expect(strokeStyles.slice(0, 4)).toEqual([
            'rgba(40, 31, 24, 0.14)',
            'rgba(40, 31, 24, 0.14)',
            'rgba(40, 31, 24, 0.14)',
            'rgba(40, 31, 24, 0.14)',
        ]);
        expect(strokeStyles[4]).toBe('rgba(40, 31, 24, 0.45)');

        expect(textStyles).toEqual([
            { text: '100 Hz', fillStyle: '#4c4540' },
            { text: '1 kHz', fillStyle: '#4c4540' },
            { text: '10 kHz', fillStyle: '#4c4540' },
            { text: 'LP', fillStyle: '#0f343a' },
            { text: 'drag to adjust', fillStyle: '#4c4540' },
        ]);
        expect(textStyles.some((entry) => entry.fillStyle === '#383838')).toBe(false);
    });

    it('uses compact frequency labels below 260px width', () => {
        applyTokens(LIGHT_THEME_TOKENS);

        const ctx = document.createElement('canvas').getContext('2d')!;
        const texts: string[] = [];
        vi.spyOn(ctx, 'fillText').mockImplementation((text: string) => {
            texts.push(text);
        });
        spyOnGetContext(ctx);

        render(<FilterResponse cutoff={1000} resonance={0.7} filterType={0} width={200} height={80} />);

        expect(texts).toContain('100');
        expect(texts).toContain('1k');
        expect(texts).toContain('10k');
        expect(texts).not.toContain('100 Hz');
    });

    it('redraws with updated theme token colors when the document theme class changes', async () => {
        const styleEl = installThemeStylesheet();
        try {
            resetResolvedTokenCache();
            document.documentElement.classList.add('light');

            const ctx = document.createElement('canvas').getContext('2d')!;
            const addColorStopCalls: Array<[number, string]> = [];
            vi.spyOn(ctx, 'createLinearGradient').mockImplementation(() => ({
                addColorStop: vi.fn((offset: number, color: string) => {
                    addColorStopCalls.push([offset, color]);
                }),
            }));

            const textStyles: Array<{ text: string; fillStyle: string | CanvasGradient | CanvasPattern }> = [];
            vi.spyOn(ctx, 'fillText').mockImplementation((text: string) => {
                textStyles.push({ text, fillStyle: ctx.fillStyle });
            });

            spyOnGetContext(ctx);

            render(
                <FilterResponse
                    cutoff={1000}
                    resonance={0.7}
                    filterType={0}
                    width={320}
                    height={120}
                    onParamChange={vi.fn()}
                />
            );
            expect(addColorStopCalls[0]).toEqual([0, '#dfd9d0']);
            expect(textStyles.at(-1)).toEqual({ text: 'drag to adjust', fillStyle: '#4c4540' });

            addColorStopCalls.length = 0;
            textStyles.length = 0;

            document.documentElement.classList.remove('light');
            document.documentElement.classList.add('dark');

            await waitFor(() => {
                expect(addColorStopCalls[0]).toEqual([0, '#0e0c0b']);
                expect(addColorStopCalls[1]).toEqual([1, '#070503']);
                expect(textStyles.at(-1)).toEqual({ text: 'drag to adjust', fillStyle: '#a3a3a3' });
            });
        } finally {
            styleEl.remove();
        }
    });

    it('shows a live readout while dragging and restores the hint on release', () => {
        applyTokens(LIGHT_THEME_TOKENS);

        const ctx = document.createElement('canvas').getContext('2d')!;
        const textStyles: Array<{ text: string; fillStyle: string | CanvasGradient | CanvasPattern }> = [];
        vi.spyOn(ctx, 'fillText').mockImplementation((text: string) => {
            textStyles.push({ text, fillStyle: ctx.fillStyle });
        });
        spyOnGetContext(ctx);

        render(
            <FilterResponse
                cutoff={1000}
                resonance={0.7}
                filterType={0}
                width={200}
                height={80}
                onParamChange={vi.fn()}
            />
        );
        const canvas = screen.getByRole('img', {
            name: 'Filter frequency response — drag to adjust cutoff and resonance',
        });
        if (!(canvas instanceof HTMLCanvasElement)) {
            throw new TypeError('Expected FilterResponse canvas');
        }
        installPointerCaptureMock(canvas);

        textStyles.length = 0;
        fireEvent.pointerDown(canvas, { clientX: 100, clientY: 20, pointerId: 1 });
        fireEvent.pointerMove(canvas, { clientX: 100, clientY: 20, pointerId: 1 });

        expect(textStyles.some((entry) => entry.text === '632 Hz · Q 15.0' && entry.fillStyle === '#1e1916')).toBe(
            true
        );

        textStyles.length = 0;
        fireEvent.pointerUp(canvas, { pointerId: 1 });

        expect(textStyles.some((entry) => entry.text === 'drag to adjust' && entry.fillStyle === '#4c4540')).toBe(true);
    });

    it.each(['pointerCancel', 'lostPointerCapture'] as const)(
        'restores the drag hint when dragging ends via %s',
        (eventType) => {
            applyTokens(LIGHT_THEME_TOKENS);

            const ctx = document.createElement('canvas').getContext('2d')!;
            const texts: string[] = [];
            vi.spyOn(ctx, 'fillText').mockImplementation((text: string) => {
                texts.push(text);
            });
            spyOnGetContext(ctx);

            render(
                <FilterResponse
                    cutoff={1000}
                    resonance={0.7}
                    filterType={0}
                    width={200}
                    height={80}
                    onParamChange={vi.fn()}
                />
            );
            const canvas = screen.getByRole('img', {
                name: 'Filter frequency response — drag to adjust cutoff and resonance',
            });
            if (!(canvas instanceof HTMLCanvasElement)) {
                throw new TypeError('Expected FilterResponse canvas');
            }
            installPointerCaptureMock(canvas);

            fireEvent.pointerDown(canvas, { clientX: 100, clientY: 20, pointerId: 1 });
            fireEvent.pointerMove(canvas, { clientX: 100, clientY: 20, pointerId: 1 });

            texts.length = 0;
            fireEvent[eventType](canvas, { pointerId: 1 });

            expect(texts).toContain('drag to adjust');
        }
    );
});
