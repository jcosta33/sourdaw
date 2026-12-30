import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { EQCurve } from '../EQCurve';

type GetContext2d = (contextId: '2d', options?: CanvasRenderingContext2DSettings) => CanvasRenderingContext2D | null;

const spyOnGetContext = (ctx: CanvasRenderingContext2D): void => {
    const proto: { getContext: GetContext2d } = HTMLCanvasElement.prototype;
    vi.spyOn(proto, 'getContext').mockReturnValue(ctx);
};

const LIGHT_THEME_TOKENS = {
    '--color-bg-well': '#dfd9d0',
    '--color-bg-panelInset': '#d8d1c7',
    '--color-accent-cyan': '#0f343a',
    '--color-accent-orange': '#b5560f',
    '--color-accent-lavender': '#5e4b8b',
    '--color-text-secondary': '#4c4540',
    '--color-text-primary': '#1e1916',
    '--color-meter-grid': 'rgba(40, 31, 24, 0.14)',
    '--color-meter-peakHold': 'rgba(40, 31, 24, 0.45)',
} as const;

const DARK_THEME_TOKENS = {
    '--color-bg-well': '#0e0c0b',
    '--color-bg-panelInset': '#070503',
    '--color-accent-cyan': '#7fb8c4',
    '--color-accent-orange': '#f1a54b',
    '--color-accent-lavender': '#a89bc4',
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

const baseEqProps = {
    lowGain: 0,
    lowFreq: 120,
    lowQ: 0.7,
    midGain: 0,
    midFreq: 1000,
    midQ: 1,
    highGain: 0,
    highFreq: 8000,
    highQ: 0.7,
};

describe('EQCurve', () => {
    afterEach(() => {
        clearTokens();
        vi.restoreAllMocks();
    });

    it('should render canvas', () => {
        const { container } = render(<EQCurve {...baseEqProps} />);
        expect(container.querySelector('canvas')).toBeInTheDocument();
    });

    it.each([
        { width: 295, midGain: 0 },
        { width: 295, midGain: -12 },
        { width: 220, midGain: 0 },
        { width: 220, midGain: -12 },
        { width: 220, midGain: 0, lowFreq: 30 },
    ])('backs the zero reference at $width px and $midGain dB', ({ width, midGain, lowFreq = 120 }) => {
        applyTokens(LIGHT_THEME_TOKENS);

        const ctx = document.createElement('canvas').getContext('2d')!;
        const backgrounds: Array<{
            x: number;
            y: number;
            width: number;
            height: number;
            color: string | CanvasGradient | CanvasPattern;
        }> = [];
        const fillRect = vi.spyOn(ctx, 'fillRect').mockImplementation((x, y, rectWidth, rectHeight) => {
            backgrounds.push({ x, y, width: rectWidth, height: rectHeight, color: ctx.fillStyle });
        });
        const labelColors: Array<string | CanvasGradient | CanvasPattern> = [];
        const fillText = vi.spyOn(ctx, 'fillText').mockImplementation((text) => {
            if (text === '0 dB') {
                labelColors.push(ctx.fillStyle);
            }
        });
        const curveStrokeOrders: number[] = [];
        const stroke = vi.spyOn(ctx, 'stroke').mockImplementation(() => {
            if (ctx.strokeStyle === LIGHT_THEME_TOKENS['--color-accent-cyan'] && ctx.lineWidth === 1.5) {
                curveStrokeOrders.push(stroke.mock.invocationCallOrder.at(-1)!);
            }
        });
        const arc = vi.spyOn(ctx, 'arc');
        spyOnGetContext(ctx);

        render(
            <EQCurve
                {...baseEqProps}
                lowFreq={lowFreq}
                midGain={midGain}
                width={width}
                height={100}
                onParamChange={vi.fn()}
            />
        );

        const labelIndex = fillText.mock.calls.findIndex(([text]) => text === '0 dB');
        expect(labelIndex).toBeGreaterThanOrEqual(0);
        const label = fillText.mock.calls[labelIndex]!;
        const labelOrder = fillText.mock.invocationCallOrder[labelIndex]!;
        const lastCurveStrokeOrder = Math.max(...curveStrokeOrders);
        const backingIndex = backgrounds.findIndex(
            (background) =>
                background.color === LIGHT_THEME_TOKENS['--color-bg-well'] &&
                background.width <= 35 &&
                background.height <= 17 &&
                background.x <= label[1] &&
                background.y <= label[2] - 9 &&
                background.x + background.width >= label[1] + 22 &&
                background.y + background.height >= label[2] + 2
        );
        expect(backingIndex).toBeGreaterThanOrEqual(0);
        expect(labelColors).toEqual([LIGHT_THEME_TOKENS['--color-text-secondary']]);
        expect(fillRect.mock.invocationCallOrder[backingIndex]!).toBeGreaterThan(lastCurveStrokeOrder);
        expect(fillRect.mock.invocationCallOrder[backingIndex]!).toBeLessThan(arc.mock.invocationCallOrder[0]!);
        expect(fillRect.mock.invocationCallOrder[backingIndex]!).toBeLessThan(labelOrder);
        expect(fillText.mock.calls.map(([text]) => text)).toEqual(expect.arrayContaining(['+12', '-12']));
    });

    it.each([
        { band: 'mid', startX: 113, endX: 100, endY: 20, frequency: 632, gain: 12 },
        { band: 'high', startX: 173, endX: 180, endY: 60, frequency: 10024, gain: -12 },
    ])('routes the $band band drag and stops after release', ({ band, startX, endX, endY, frequency, gain }) => {
        const onParamChange = vi.fn();
        render(<EQCurve {...baseEqProps} onParamChange={onParamChange} />);
        const canvas = screen.getByRole('img', { name: 'EQ frequency response — drag band dots to adjust' });

        fireEvent.pointerDown(canvas, { clientX: startX, pointerId: 1 });
        fireEvent.pointerMove(canvas, { clientX: endX, clientY: endY, pointerId: 1 });
        expect(onParamChange.mock.calls).toEqual([
            [`eq-${band}-freq`, frequency],
            [`eq-${band}-gain`, gain],
        ]);

        fireEvent.pointerUp(canvas, { pointerId: 1 });
        fireEvent.pointerMove(canvas, { clientX: 50, clientY: 40, pointerId: 1 });
        expect(onParamChange).toHaveBeenCalledTimes(2);
    });

    it('uses resolved theme tokens, frequency labels, and dB reference labels at wide/tall size', () => {
        applyTokens(LIGHT_THEME_TOKENS);

        const ctx = document.createElement('canvas').getContext('2d')!;
        const addColorStopCalls: Array<[number, string]> = [];
        vi.spyOn(ctx, 'createLinearGradient').mockImplementation(() => ({
            addColorStop: vi.fn((offset: number, color: string) => {
                addColorStopCalls.push([offset, color]);
            }),
        }));

        const textStyles: Array<{ text: string; fillStyle: string | CanvasGradient | CanvasPattern; y: number }> = [];
        vi.spyOn(ctx, 'fillText').mockImplementation((text: string, _x: number, y: number) => {
            textStyles.push({ text, fillStyle: ctx.fillStyle, y });
        });

        const strokeStyles: Array<string | CanvasGradient | CanvasPattern> = [];
        vi.spyOn(ctx, 'stroke').mockImplementation(() => {
            strokeStyles.push(ctx.strokeStyle);
        });

        spyOnGetContext(ctx);

        render(<EQCurve {...baseEqProps} width={320} height={140} onParamChange={vi.fn()} />);

        expect(addColorStopCalls[0]).toEqual([0, '#dfd9d0']);
        expect(addColorStopCalls[1]).toEqual([1, '#d8d1c7']);
        expect(addColorStopCalls.some(([, color]) => color === '#060608')).toBe(false);

        expect(strokeStyles[0]).toBe('rgba(40, 31, 24, 0.45)');
        expect(strokeStyles.slice(1, 6)).toEqual([
            'rgba(40, 31, 24, 0.14)',
            'rgba(40, 31, 24, 0.14)',
            'rgba(40, 31, 24, 0.14)',
            'rgba(40, 31, 24, 0.14)',
            'rgba(40, 31, 24, 0.14)',
        ]);

        const renderedTexts = textStyles.map((entry) => entry.text);
        expect(renderedTexts).toContain('100 Hz');
        expect(renderedTexts).toContain('1 kHz');
        expect(renderedTexts).toContain('10 kHz');
        expect(renderedTexts).toContain('+12');
        expect(renderedTexts).toContain('0 dB');
        expect(renderedTexts).toContain('-12');
        expect(renderedTexts).toContain('drag bands');

        expect(textStyles.find((entry) => entry.text === 'L')?.fillStyle).toBe('#b5560f');
        expect(textStyles.find((entry) => entry.text === 'M')?.fillStyle).toBe('#0f343a');
        expect(textStyles.find((entry) => entry.text === 'H')?.fillStyle).toBe('#5e4b8b');
        expect(textStyles.some((entry) => entry.fillStyle === '#383838')).toBe(false);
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

            render(<EQCurve {...baseEqProps} width={320} height={140} onParamChange={vi.fn()} />);
            expect(addColorStopCalls[0]).toEqual([0, '#dfd9d0']);
            expect(textStyles.find((entry) => entry.text === 'drag bands')?.fillStyle).toBe('#4c4540');

            addColorStopCalls.length = 0;
            textStyles.length = 0;

            document.documentElement.classList.remove('light');
            document.documentElement.classList.add('dark');

            await waitFor(() => {
                expect(addColorStopCalls[0]).toEqual([0, '#0e0c0b']);
                expect(addColorStopCalls[1]).toEqual([1, '#070503']);
                expect(textStyles.find((entry) => entry.text === 'drag bands')?.fillStyle).toBe('#a3a3a3');
                expect(textStyles.find((entry) => entry.text === 'L')?.fillStyle).toBe('#f1a54b');
            });
        } finally {
            styleEl.remove();
        }
    });

    it('reports active band changes and renders a live readout while dragging', () => {
        applyTokens(LIGHT_THEME_TOKENS);

        const ctx = document.createElement('canvas').getContext('2d')!;
        const textStyles: Array<{ text: string; fillStyle: string | CanvasGradient | CanvasPattern }> = [];
        vi.spyOn(ctx, 'fillText').mockImplementation((text: string) => {
            textStyles.push({ text, fillStyle: ctx.fillStyle });
        });
        spyOnGetContext(ctx);

        const onActiveBandChange = vi.fn();
        render(<EQCurve {...baseEqProps} onParamChange={vi.fn()} onActiveBandChange={onActiveBandChange} />);
        const canvas = screen.getByRole('img', { name: 'EQ frequency response — drag band dots to adjust' });
        if (!(canvas instanceof HTMLCanvasElement)) {
            throw new TypeError('Expected EQCurve canvas');
        }
        installPointerCaptureMock(canvas);

        textStyles.length = 0;
        fireEvent.pointerDown(canvas, { clientX: 113, clientY: 40, pointerId: 1 });
        expect(onActiveBandChange).toHaveBeenCalledWith('mid');

        fireEvent.pointerMove(canvas, { clientX: 100, clientY: 20, pointerId: 1 });
        expect(
            textStyles.some((entry) => entry.text === 'MID · 632 Hz · +12.0 dB' && entry.fillStyle === '#4c4540')
        ).toBe(true);

        textStyles.length = 0;
        fireEvent.pointerUp(canvas, { pointerId: 1 });
        expect(onActiveBandChange).toHaveBeenLastCalledWith(null);
        expect(textStyles.some((entry) => entry.text === 'drag bands' && entry.fillStyle === '#4c4540')).toBe(true);
    });

    it('flips band labels below the dot when high boost puts the dot near the top edge', () => {
        applyTokens(LIGHT_THEME_TOKENS);

        const ctx = document.createElement('canvas').getContext('2d')!;
        const textCoords: Array<{ text: string; y: number }> = [];
        vi.spyOn(ctx, 'fillText').mockImplementation((text: string, _x: number, y: number) => {
            textCoords.push({ text, y });
        });
        spyOnGetContext(ctx);

        render(<EQCurve {...baseEqProps} midGain={24} width={320} height={140} onParamChange={vi.fn()} />);

        const midLabel = textCoords.find((entry) => entry.text === 'M');
        expect(midLabel).toBeDefined();
        expect(midLabel!.y).toBe(17);
    });

    it('uses compact frequency labels and omits 0 dB label at compact size', () => {
        applyTokens(LIGHT_THEME_TOKENS);

        const ctx = document.createElement('canvas').getContext('2d')!;
        const texts: string[] = [];
        vi.spyOn(ctx, 'fillText').mockImplementation((text: string) => {
            texts.push(text);
        });
        spyOnGetContext(ctx);

        render(<EQCurve {...baseEqProps} width={172} height={80} />);

        expect(texts).toContain('100');
        expect(texts).toContain('1k');
        expect(texts).toContain('10k');
        expect(texts).not.toContain('0 dB');
    });

    it('clamps band labels above bottom frequency scale labels on extreme cuts', () => {
        applyTokens(LIGHT_THEME_TOKENS);

        const ctx = document.createElement('canvas').getContext('2d')!;
        const textCoords: Array<{ text: string; y: number }> = [];
        vi.spyOn(ctx, 'fillText').mockImplementation((text: string, _x: number, y: number) => {
            textCoords.push({ text, y });
        });
        spyOnGetContext(ctx);

        render(
            <EQCurve {...baseEqProps} lowFreq={100} lowGain={-24} width={416} height={140} onParamChange={vi.fn()} />
        );

        const lowLabel = textCoords.find((entry) => entry.text === 'L');
        expect(lowLabel).toBeDefined();
        expect(lowLabel!.y).toBeLessThanOrEqual(124);
    });

    it.each(['pointerCancel', 'lostPointerCapture'] as const)(
        'clears active drag readout and notifies null on %s',
        (eventType) => {
            applyTokens(LIGHT_THEME_TOKENS);

            const ctx = document.createElement('canvas').getContext('2d')!;
            const texts: string[] = [];
            vi.spyOn(ctx, 'fillText').mockImplementation((text: string) => {
                texts.push(text);
            });
            spyOnGetContext(ctx);

            const onActiveBandChange = vi.fn();
            render(<EQCurve {...baseEqProps} onParamChange={vi.fn()} onActiveBandChange={onActiveBandChange} />);
            const canvas = screen.getByRole('img', { name: 'EQ frequency response — drag band dots to adjust' });
            if (!(canvas instanceof HTMLCanvasElement)) {
                throw new TypeError('Expected EQCurve canvas');
            }
            installPointerCaptureMock(canvas);

            fireEvent.pointerDown(canvas, { clientX: 113, clientY: 40, pointerId: 1 });
            fireEvent.pointerMove(canvas, { clientX: 100, clientY: 20, pointerId: 1 });
            expect(onActiveBandChange).toHaveBeenCalledWith('mid');

            texts.length = 0;
            fireEvent[eventType](canvas, { pointerId: 1 });
            expect(onActiveBandChange).toHaveBeenLastCalledWith(null);
            expect(texts).toContain('drag bands');
        }
    );

    it('runs one gesture lifecycle around a band drag', () => {
        const onParamChange = vi.fn();
        const onGestureStart = vi.fn(() => 7);
        const isGestureCurrent = vi.fn((token: number) => token === 7);
        const onGestureCommit = vi.fn();
        const onGestureCancel = vi.fn();
        render(
            <EQCurve
                {...baseEqProps}
                onParamChange={onParamChange}
                onGestureStart={onGestureStart}
                isGestureCurrent={isGestureCurrent}
                onGestureCommit={onGestureCommit}
                onGestureCancel={onGestureCancel}
            />
        );
        const canvas = screen.getByRole('img', { name: 'EQ frequency response — drag band dots to adjust' });
        if (!(canvas instanceof HTMLCanvasElement)) {
            throw new TypeError('Expected EQCurve canvas');
        }
        installPointerCaptureMock(canvas);

        fireEvent.pointerDown(canvas, { clientX: 113, clientY: 40, pointerId: 1 });
        expect(onGestureStart).toHaveBeenCalledTimes(1);
        expect(isGestureCurrent).toHaveBeenCalledWith(7);

        fireEvent.pointerMove(canvas, { clientX: 100, clientY: 20, pointerId: 1 });
        expect(onParamChange.mock.calls).toEqual([
            ['eq-mid-freq', 632],
            ['eq-mid-gain', 12],
        ]);

        fireEvent.pointerUp(canvas, { pointerId: 1 });
        expect(onGestureCommit).toHaveBeenCalledTimes(1);
        expect(onGestureCancel).not.toHaveBeenCalled();

        fireEvent.pointerMove(canvas, { clientX: 50, clientY: 40, pointerId: 1 });
        expect(onParamChange).toHaveBeenCalledTimes(2);
    });

    it('keeps the active band drag owned by the pointer that started it', () => {
        const onParamChange = vi.fn();
        const onGestureStart = vi.fn(() => 7);
        const onGestureCommit = vi.fn();
        const onGestureCancel = vi.fn();
        render(
            <EQCurve
                {...baseEqProps}
                onParamChange={onParamChange}
                onGestureStart={onGestureStart}
                onGestureCommit={onGestureCommit}
                onGestureCancel={onGestureCancel}
            />
        );
        const canvas = screen.getByRole('img', { name: 'EQ frequency response — drag band dots to adjust' });
        if (!(canvas instanceof HTMLCanvasElement)) {
            throw new TypeError('Expected EQCurve canvas');
        }
        installPointerCaptureMock(canvas);

        fireEvent.pointerDown(canvas, { clientX: 113, clientY: 40, pointerId: 1 });
        fireEvent.pointerDown(canvas, { clientX: 100, clientY: 20, pointerId: 2 });
        expect(onGestureStart).toHaveBeenCalledTimes(1);

        fireEvent.pointerMove(canvas, { clientX: 60, clientY: 30, pointerId: 2 });
        fireEvent.pointerUp(canvas, { pointerId: 2 });
        fireEvent.pointerCancel(canvas, { pointerId: 2 });
        fireEvent.lostPointerCapture(canvas, { pointerId: 2 });
        expect(onParamChange).not.toHaveBeenCalled();
        expect(onGestureCommit).not.toHaveBeenCalled();
        expect(onGestureCancel).not.toHaveBeenCalled();

        fireEvent.pointerMove(canvas, { clientX: 100, clientY: 20, pointerId: 1 });
        expect(onParamChange.mock.calls).toEqual([
            ['eq-mid-freq', 632],
            ['eq-mid-gain', 12],
        ]);
        fireEvent.pointerUp(canvas, { pointerId: 1 });
        expect(onGestureCommit).toHaveBeenCalledTimes(1);
        expect(onGestureCancel).not.toHaveBeenCalled();
    });

    it.each(['pointerCancel', 'lostPointerCapture'] as const)(
        'cancels the gesture when %s ends the drag',
        (eventType) => {
            const onParamChange = vi.fn();
            const onGestureCommit = vi.fn();
            const onGestureCancel = vi.fn();
            render(
                <EQCurve
                    {...baseEqProps}
                    onParamChange={onParamChange}
                    onGestureStart={() => 7}
                    onGestureCommit={onGestureCommit}
                    onGestureCancel={onGestureCancel}
                />
            );
            const canvas = screen.getByRole('img', { name: 'EQ frequency response — drag band dots to adjust' });
            if (!(canvas instanceof HTMLCanvasElement)) {
                throw new TypeError('Expected EQCurve canvas');
            }
            installPointerCaptureMock(canvas);

            fireEvent.pointerDown(canvas, { clientX: 113, clientY: 40, pointerId: 1 });
            fireEvent.pointerMove(canvas, { clientX: 100, clientY: 20, pointerId: 1 });
            fireEvent[eventType](canvas, { pointerId: 1 });

            expect(onGestureCancel).toHaveBeenCalledTimes(1);
            expect(onGestureCommit).not.toHaveBeenCalled();
        }
    );

    it('refuses a drag the gesture cannot own and cancels one whose authority lapses', () => {
        const onParamChange = vi.fn();
        const onGestureCancel = vi.fn();
        const { rerender } = render(
            <EQCurve
                {...baseEqProps}
                onParamChange={onParamChange}
                onGestureStart={() => -1}
                onGestureCancel={onGestureCancel}
            />
        );
        const canvas = screen.getByRole('img', { name: 'EQ frequency response — drag band dots to adjust' });
        if (!(canvas instanceof HTMLCanvasElement)) {
            throw new TypeError('Expected EQCurve canvas');
        }
        installPointerCaptureMock(canvas);

        fireEvent.pointerDown(canvas, { clientX: 113, clientY: 40, pointerId: 1 });
        fireEvent.pointerMove(canvas, { clientX: 100, clientY: 20, pointerId: 1 });
        expect(onParamChange).not.toHaveBeenCalled();
        expect(onGestureCancel).not.toHaveBeenCalled();

        let current = true;
        rerender(
            <EQCurve
                {...baseEqProps}
                onParamChange={onParamChange}
                onGestureStart={() => 7}
                isGestureCurrent={() => current}
                onGestureCancel={onGestureCancel}
            />
        );
        fireEvent.pointerDown(canvas, { clientX: 113, clientY: 40, pointerId: 1 });
        current = false;
        fireEvent.pointerMove(canvas, { clientX: 100, clientY: 20, pointerId: 1 });
        expect(onParamChange).not.toHaveBeenCalled();
        expect(onGestureCancel).toHaveBeenCalledTimes(1);
    });
});
