/**
 * Delay Tap Visualization — Canvas2D tap pattern display.
 *
 * Shows the delay feedback pattern as descending echo taps.
 * Each tap is a vertical bar whose height represents amplitude,
 * spaced by the delay time and decaying by the feedback amount.
 * Uses cyan accent (routing/secondary) for consistency.
 */
import { type ReactElement, useRef, useEffect } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { useFontRevision } from '#/components/useFontRevision';
import { resolveToken } from '#/utils/UI/resolveToken';

import { visualizerFont } from './visualizerText';

type DelayTapsProps = {
    time: number; // ms, delay time
    feedback: number; // 0–0.95, feedback amount
    mix: number; // 0–1, dry/wet
    width?: number;
    height?: number;
    onParamChange?: (paramId: string, value: number) => void;
};

type DragTarget = 'time' | 'feedback';

type DelayTapsPalette = {
    bgTop: string;
    bgBottom: string;
    accentCyan: string;
    labelColor: string;
    gridColor: string;
    dryBarColor: string;
};

type DelayTapsLayout = {
    pad: number;
    plotW: number;
    plotH: number;
    maxTaps: number;
    totalDuration: number;
    barWidth: number;
};

type DrawDelayTapsParams = {
    time: number;
    feedback: number;
    mix: number;
    width: number;
    height: number;
    showDragHint: boolean;
};

const readDelayTapsPalette = (): DelayTapsPalette => ({
    bgTop: resolveToken('--color-bg-well', '#0e0c0b'),
    bgBottom: resolveToken('--color-bg-panelInset', '#070503'),
    accentCyan: resolveToken('--color-accent-cyan', '#7fb8c4'),
    labelColor: resolveToken('--color-text-secondary', '#a3a3a3'),
    gridColor: resolveToken('--color-meter-grid', 'rgba(255, 255, 255, 0.08)'),
    dryBarColor: resolveToken('--color-meter-peakHold', 'rgba(255, 255, 255, 0.4)'),
});

type DelayTapsRenderParams = {
    layout: DelayTapsLayout;
    time: number;
    feedback: number;
    mix: number;
};

const traceDecayEnvelope = (ctx: CanvasRenderingContext2D, params: DelayTapsRenderParams): void => {
    const { layout, time, feedback, mix } = params;
    const { pad, plotW, plotH, maxTaps, totalDuration, barWidth } = layout;
    ctx.beginPath();
    ctx.moveTo(pad + barWidth, pad + plotH - mix * plotH);
    for (let tap = 1; tap <= maxTaps; tap++) {
        const amplitude = mix * feedback ** (tap - 1);
        if (amplitude < 0.01) {
            break;
        }
        const tapTime = time * tap;
        const xPos = pad + (tapTime / totalDuration) * plotW;
        const yPos = pad + plotH - amplitude * plotH;
        ctx.lineTo(xPos, yPos);
    }
};

const drawDelayTapsBars = (
    ctx: CanvasRenderingContext2D,
    params: DelayTapsRenderParams & { accentCyan: string }
): void => {
    const { layout, time, feedback, mix, accentCyan } = params;
    const { pad, plotW, plotH, maxTaps, totalDuration, barWidth } = layout;
    for (let tap = 1; tap <= maxTaps; tap++) {
        const amplitude = mix * feedback ** (tap - 1);
        if (amplitude < 0.01) {
            break;
        }

        const tapTime = time * tap;
        const xPos = pad + (tapTime / totalDuration) * plotW;
        const barH = amplitude * plotH;

        const tapTopAlpha = Math.round(Math.min(1, 0.35 + amplitude * 0.65) * 255)
            .toString(16)
            .padStart(2, '0');
        const grad = ctx.createLinearGradient(0, pad + plotH - barH, 0, pad + plotH);
        grad.addColorStop(0, `${accentCyan}${tapTopAlpha}`);
        grad.addColorStop(1, `${accentCyan}33`);
        ctx.fillStyle = grad;
        ctx.fillRect(xPos - barWidth / 2, pad + plotH - barH, barWidth, barH);

        const tapHighlightAlpha = Math.round(Math.min(1, 0.5 + amplitude * 0.5) * 255)
            .toString(16)
            .padStart(2, '0');
        ctx.fillStyle = `${accentCyan}${tapHighlightAlpha}`;
        ctx.fillRect(xPos - barWidth / 2, pad + plotH - barH, barWidth, 1);
    }
};

const drawDelayTaps = (
    canvas: HTMLCanvasElement,
    ctx: CanvasRenderingContext2D,
    params: DrawDelayTapsParams
): { firstTapX: number; envelopeY: number } => {
    const { time, feedback, mix, width, height, showDragHint } = params;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const palette = readDelayTapsPalette();
    const bgGrad = ctx.createLinearGradient(0, 0, 0, height);
    bgGrad.addColorStop(0, palette.bgTop);
    bgGrad.addColorStop(1, palette.bgBottom);
    ctx.fillStyle = bgGrad;
    ctx.beginPath();
    ctx.roundRect(0, 0, width, height, 4);
    ctx.fill();

    const pad = 6;
    const plotW = width - pad * 2;
    const plotH = height - pad * 2;
    const maxTaps = Math.min(12, Math.max(2, Math.floor(2000 / time)));
    const totalDuration = time * maxTaps;
    const barWidth = Math.max(2, Math.min(8, (plotW / maxTaps) * 0.4));
    const layout: DelayTapsLayout = { pad, plotW, plotH, maxTaps, totalDuration, barWidth };

    // Baseline — subtle dotted
    ctx.strokeStyle = palette.gridColor;
    ctx.lineWidth = 0.5;
    ctx.setLineDash([1, 4]);
    ctx.beginPath();
    ctx.moveTo(pad, pad + plotH);
    ctx.lineTo(pad + plotW, pad + plotH);
    ctx.stroke();
    ctx.setLineDash([]);

    // Dry signal bar and label
    const dryBarH = plotH * 0.9;
    ctx.fillStyle = palette.dryBarColor;
    ctx.fillRect(pad, pad + plotH - dryBarH, barWidth, dryBarH);
    ctx.fillStyle = palette.labelColor;
    ctx.font = visualizerFont('sans');
    ctx.textAlign = 'center';
    ctx.fillText('D', pad + barWidth / 2, pad + plotH - dryBarH - 2);

    const renderParams: DelayTapsRenderParams = { layout, time, feedback, mix };
    drawDelayTapsBars(ctx, { ...renderParams, accentCyan: palette.accentCyan });

    // Decay envelope — glow then sharp dashed line
    traceDecayEnvelope(ctx, renderParams);
    ctx.strokeStyle = `${palette.accentCyan}33`;
    ctx.lineWidth = 4;
    ctx.stroke();

    traceDecayEnvelope(ctx, renderParams);
    ctx.strokeStyle = `${palette.accentCyan}cc`;
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 2]);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = palette.labelColor;
    ctx.font = visualizerFont('mono');
    ctx.textAlign = 'right';
    ctx.fillText(`${Math.round(time)}ms`, width - pad, height - 2);

    if (showDragHint) {
        ctx.fillStyle = palette.labelColor;
        ctx.font = visualizerFont('sans');
        ctx.textAlign = 'center';
        ctx.fillText('drag to adjust', width / 2, pad + 8);
    }

    return {
        firstTapX: pad + (time / totalDuration) * plotW,
        envelopeY: pad + plotH - mix * plotH,
    };
};

const pickDragTarget = (mx: number, my: number, firstTapX: number, envelopeY: number): DragTarget => {
    const distToTap = Math.abs(mx - firstTapX);
    const distToEnvelope = Math.abs(my - envelopeY);
    if (distToTap < 20) {
        return 'time';
    }
    if (distToEnvelope < 20) {
        return 'feedback';
    }
    return distToTap < distToEnvelope ? 'time' : 'feedback';
};

const computeDraggedParam = (
    target: DragTarget,
    point: { mx: number; my: number },
    size: { width: number; height: number }
): { paramId: string; value: number } => {
    const pad = 6;
    if (target === 'time') {
        const xRatio = Math.max(0, Math.min(1, (point.mx - pad) / (size.width - pad * 2)));
        return { paramId: 'delay-time', value: 1 + xRatio * (2000 - 1) };
    }
    const yRatio = 1 - (point.my - pad) / (size.height - pad * 2);
    return { paramId: 'delay-feedback', value: Math.max(0, Math.min(0.95, yRatio)) };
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

export const DelayTaps = ({
    time,
    feedback,
    mix,
    width = 200,
    height = 50,
    onParamChange,
}: ClosedProps<DelayTapsProps>): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const isDraggingRef = useRef(false);
    const dragTargetRef = useRef<DragTarget | null>(null);
    const isInteractive = !!onParamChange;
    const firstTapXRef = useRef(0);
    const envelopeYRef = useRef(0);
    const fontRevision = useFontRevision();

    useEffect(() => {
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext('2d');
        if (!canvas || !ctx) {
            return undefined;
        }
        return observeThemeRedraw(() => {
            const showDragHint = isInteractive && !isDraggingRef.current;
            const hitPoints = drawDelayTaps(canvas, ctx, { time, feedback, mix, width, height, showDragHint });
            firstTapXRef.current = hitPoints.firstTapX;
            envelopeYRef.current = hitPoints.envelopeY;
        });
    }, [time, feedback, mix, width, height, isInteractive, fontRevision]);

    const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
        const canvas = canvasRef.current;
        if (!onParamChange || !canvas) {
            return;
        }
        const rect = canvas.getBoundingClientRect();
        dragTargetRef.current = pickDragTarget(
            event.clientX - rect.left,
            event.clientY - rect.top,
            firstTapXRef.current,
            envelopeYRef.current
        );
        isDraggingRef.current = true;
        canvas.setPointerCapture(event.pointerId);
        canvas.style.cursor = 'grabbing';
    };

    const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
        const canvas = canvasRef.current;
        const target = dragTargetRef.current;
        if (!onParamChange || !isDraggingRef.current || !target || !canvas) {
            return;
        }
        const rect = canvas.getBoundingClientRect();
        const point = { mx: event.clientX - rect.left, my: event.clientY - rect.top };
        const { paramId, value } = computeDraggedParam(target, point, { width, height });
        onParamChange(paramId, value);
    };

    const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
        const canvas = canvasRef.current;
        if (!onParamChange || !canvas) {
            return;
        }
        isDraggingRef.current = false;
        dragTargetRef.current = null;
        canvas.releasePointerCapture(event.pointerId);
        canvas.style.cursor = 'grab';
    };

    return (
        <canvas
            ref={canvasRef}
            style={{ width, height, cursor: isInteractive ? 'grab' : undefined }}
            className="rounded border border-border/30"
            aria-label="Delay tap pattern"
            role="img"
            onPointerDown={isInteractive ? handlePointerDown : undefined}
            onPointerMove={isInteractive ? handlePointerMove : undefined}
            onPointerUp={isInteractive ? handlePointerUp : undefined}
        />
    );
};
