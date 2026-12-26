/**
 * Reverb Decay Visualization — Canvas2D impulse decay envelope.
 *
 * Draws a stylized impulse response envelope showing the approximate
 * decay character based on size, decay time, damping, and predelay.
 * Uses lavender accent (Time & Space category color) for consistency.
 */
import { type ReactElement, useRef, useEffect } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { useFontRevision } from '#/components/useFontRevision';
import { resolveToken } from '#/utils/UI/resolveToken';

import { visualizerFont } from './visualizerText';

type ReverbDecayProps = {
    size: number; // 0–1, room size factor
    decay: number; // seconds, RT60
    damping: number; // 0–1, high-frequency damping
    predelay: number; // ms
    width?: number;
    height?: number;
};

type ReverbDecayPalette = {
    bgTop: string;
    bgBottom: string;
    accentLavender: string;
    labelColor: string;
    gridColor: string;
};

type EnvelopeParams = {
    size: number;
    decay: number;
    damping: number;
    predelayFrac: number;
    maxTimeMs: number;
};

type PlotLayout = {
    padX: number;
    padTop: number;
    plotW: number;
    plotH: number;
    plotBottom: number;
};

const readReverbDecayPalette = (): ReverbDecayPalette => ({
    bgTop: resolveToken('--color-bg-well', '#0e0c0b'),
    bgBottom: resolveToken('--color-bg-panelInset', '#070503'),
    accentLavender: resolveToken('--color-accent-lavender', '#a89bc4'),
    labelColor: resolveToken('--color-text-secondary', '#a3a3a3'),
    gridColor: resolveToken('--color-meter-grid', 'rgba(255, 255, 255, 0.08)'),
});

const computeEnvelopeAmplitude = (tFrac: number, params: EnvelopeParams): number => {
    const { size, decay, damping, predelayFrac, maxTimeMs } = params;
    if (tFrac < predelayFrac) {
        return 0;
    }
    if (tFrac < predelayFrac + 0.02) {
        const attackFrac = (tFrac - predelayFrac) / 0.02;
        return attackFrac * (0.6 + size * 0.4);
    }
    const decayStart = predelayFrac + 0.02;
    const decayFrac = (tFrac - decayStart) / (1 - decayStart);
    const tau = decay / 6.9;
    const normalizedDecay = (tau * 1000) / maxTimeMs;
    const expDecay = Math.exp(-decayFrac / Math.max(normalizedDecay, 0.01));
    const dampFactor = 1 - damping * 0.3;
    const ripple = 1 + Math.sin(decayFrac * (30 + size * 50)) * 0.08 * expDecay;
    return (0.6 + size * 0.4) * expDecay * dampFactor * ripple;
};

const traceEnvelopePath = (
    ctx: CanvasRenderingContext2D,
    layout: PlotLayout,
    params: EnvelopeParams,
    closeForFill: boolean
): void => {
    const { padX, padTop, plotW, plotH, plotBottom } = layout;
    const steps = plotW;
    ctx.beginPath();
    if (closeForFill) {
        ctx.moveTo(padX, plotBottom);
    }

    for (let index = 0; index <= steps; index++) {
        const tFrac = index / steps;
        const xPos = padX + index;
        const amp = computeEnvelopeAmplitude(tFrac, params);
        const yPos = Math.max(padTop, plotBottom - amp * plotH);
        if (!closeForFill && index === 0) {
            ctx.moveTo(xPos, yPos);
        } else {
            ctx.lineTo(xPos, yPos);
        }
    }

    if (closeForFill) {
        ctx.lineTo(padX + plotW, plotBottom);
        ctx.closePath();
    }
};

const observeThemeRedraw = (draw: () => void): (() => void) => {
    draw();
    const observer = new MutationObserver(() => {
        draw();
    });
    observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'style'],
    });
    return () => {
        observer.disconnect();
    };
};

type DrawReverbDecayParams = {
    size: number;
    decay: number;
    damping: number;
    predelay: number;
    width: number;
    height: number;
};

const drawReverbDecay = (
    canvas: HTMLCanvasElement,
    ctx: CanvasRenderingContext2D,
    params: DrawReverbDecayParams
): void => {
    const { size, decay, damping, predelay, width, height } = params;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const palette = readReverbDecayPalette();

    const bgGrad = ctx.createLinearGradient(0, 0, 0, height);
    bgGrad.addColorStop(0, palette.bgTop);
    bgGrad.addColorStop(1, palette.bgBottom);
    ctx.fillStyle = bgGrad;
    ctx.beginPath();
    ctx.roundRect(0, 0, width, height, 4);
    ctx.fill();

    const padX = 6;
    const padTop = 6;
    const footerH = 14;
    const plotW = Math.max(1, width - padX * 2);
    const plotH = Math.max(1, height - padTop - footerH);
    const plotBottom = padTop + plotH;
    const layout: PlotLayout = { padX, padTop, plotW, plotH, plotBottom };

    // Subtle dotted gridlines strictly within plot area, plus baseline at plotBottom
    ctx.strokeStyle = palette.gridColor;
    ctx.lineWidth = 0.5;
    ctx.setLineDash([1, 4]);
    for (let index = 1; index < 4; index++) {
        const yPos = padTop + (index / 4) * plotH;
        ctx.beginPath();
        ctx.moveTo(padX, yPos);
        ctx.lineTo(padX + plotW, yPos);
        ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(padX, plotBottom);
    ctx.lineTo(padX + plotW, plotBottom);
    ctx.stroke();
    ctx.setLineDash([]);

    const maxTimeMs = Math.max(decay * 1000 * 1.2, 500);
    const predelayFrac = Math.min(predelay / maxTimeMs, 0.3);
    const envelopeParams: EnvelopeParams = { size, decay, damping, predelayFrac, maxTimeMs };

    // Gradient fill
    traceEnvelopePath(ctx, layout, envelopeParams, true);
    const grad = ctx.createLinearGradient(0, padTop, 0, plotBottom);
    grad.addColorStop(0, `${palette.accentLavender}38`);
    grad.addColorStop(1, `${palette.accentLavender}06`);
    ctx.fillStyle = grad;
    ctx.fill();

    // Stroke outline — glow pass
    traceEnvelopePath(ctx, layout, envelopeParams, false);
    ctx.strokeStyle = `${palette.accentLavender}28`;
    ctx.lineWidth = 5;
    ctx.stroke();

    // Stroke outline — sharp pass
    traceEnvelopePath(ctx, layout, envelopeParams, false);
    ctx.strokeStyle = palette.accentLavender;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Footer timing labels
    ctx.font = visualizerFont('mono');
    ctx.fillStyle = palette.labelColor;
    ctx.textBaseline = 'alphabetic';

    if (predelay > 1) {
        const pdX = padX + predelayFrac * plotW;
        ctx.beginPath();
        ctx.setLineDash([2, 2]);
        ctx.moveTo(pdX, padTop);
        ctx.lineTo(pdX, plotBottom);
        ctx.strokeStyle = `${palette.accentLavender}cc`;
        ctx.lineWidth = 0.75;
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.textAlign = 'left';
        ctx.fillText(`${Math.round(predelay)}ms`, padX, height - 3);
    }

    ctx.textAlign = 'right';
    ctx.fillText(`${decay.toFixed(1)}s`, width - padX, height - 3);
};

export const ReverbDecay = ({
    size,
    decay,
    damping,
    predelay,
    width = 200,
    height = 60,
}: ClosedProps<ReverbDecayProps>): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const fontRevision = useFontRevision();

    useEffect(() => {
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext('2d');
        if (!canvas || !ctx) {
            return undefined;
        }
        return observeThemeRedraw(() => {
            drawReverbDecay(canvas, ctx, { size, decay, damping, predelay, width, height });
        });
    }, [size, decay, damping, predelay, width, height, fontRevision]);

    return (
        <canvas
            ref={canvasRef}
            style={{ width, height }}
            className="rounded border border-border/30"
            aria-label="Reverb decay envelope"
            role="img"
        />
    );
};
