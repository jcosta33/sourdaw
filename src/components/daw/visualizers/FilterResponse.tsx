/**
 * FilterResponse — Interactive frequency response visualization.
 *
 * Draws the frequency response of LP/HP/BP/Notch filters.
 * Drag the cutoff dot horizontally to change frequency,
 * vertically to change resonance.
 */
import { type ReactElement, useRef, useEffect } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { useFontRevision } from '#/components/useFontRevision';
import { resolveToken } from '#/utils/UI/resolveToken';

import { visualizerFont } from './visualizerText';

type FilterResponseProps = {
    cutoff: number; // Hz (20–20000)
    resonance: number; // Q (0–20)
    filterType: number; // 0=LP, 1=HP, 2=BP, 3=Notch
    width?: number;
    height?: number;
    /** Called when user drags the cutoff dot */
    onParamChange?: (paramId: string, value: number) => void;
};

const MIN_FREQ = 20;
const MAX_FREQ = 20000;
const DB_RANGE = 30;
const FREQ_GRID_LINES = [100, 1000, 10000] as const;
const WIDE_THRESHOLD = 260;
const WIDE_FREQ_LABELS: ReadonlyArray<[string, number]> = [
    ['100 Hz', 100],
    ['1 kHz', 1000],
    ['10 kHz', 10000],
];
const COMPACT_FREQ_LABELS: ReadonlyArray<[string, number]> = [
    ['100', 100],
    ['1k', 1000],
    ['10k', 10000],
];

type FilterTypeLabel = 'LP' | 'HP' | 'BP' | 'Notch';
const FILTER_LABELS: FilterTypeLabel[] = ['LP', 'HP', 'BP', 'Notch'];

type FilterResponsePalette = {
    bgTop: string;
    bgBottom: string;
    accentCyan: string;
    labelColor: string;
    valueColor: string;
    gridColor: string;
    markerColor: string;
};

type DragReadout = {
    cutoff: number;
    resonance: number;
};

type DrawFilterResponseParams = {
    cutoff: number;
    resonance: number;
    filterType: number;
    width: number;
    height: number;
    isInteractive: boolean;
    dragReadout: DragReadout | null;
};

const readFilterResponsePalette = (): FilterResponsePalette => ({
    bgTop: resolveToken('--color-bg-well', '#0e0c0b'),
    bgBottom: resolveToken('--color-bg-panelInset', '#070503'),
    accentCyan: resolveToken('--color-accent-cyan', '#7fb8c4'),
    labelColor: resolveToken('--color-text-secondary', '#a3a3a3'),
    valueColor: resolveToken('--color-text-primary', '#eaeaea'),
    gridColor: resolveToken('--color-meter-grid', 'rgba(255, 255, 255, 0.08)'),
    markerColor: resolveToken('--color-meter-peakHold', 'rgba(255, 255, 255, 0.4)'),
});

const formatFreqHz = (hz: number): string => (hz >= 1000 ? `${(hz / 1000).toFixed(1)} kHz` : `${Math.round(hz)} Hz`);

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

const releasePointerCaptureSafely = (canvas: HTMLCanvasElement, pointerId: number): void => {
    if (typeof canvas.hasPointerCapture === 'function') {
        if (canvas.hasPointerCapture(pointerId)) {
            canvas.releasePointerCapture(pointerId);
        }
        return;
    }
    canvas.releasePointerCapture(pointerId);
};

const scalePointerCoords = (
    event: React.PointerEvent<HTMLCanvasElement>,
    canvas: HTMLCanvasElement,
    width: number,
    height: number
): { xPos: number; yPos: number } => {
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width > 0 ? width / rect.width : 1;
    const scaleY = rect.height > 0 ? height / rect.height : 1;
    return {
        xPos: (event.clientX - rect.left) * scaleX,
        yPos: (event.clientY - rect.top) * scaleY,
    };
};

const filterMag = (freq: number, fc: number, Q: number, type: number): number => {
    const width = freq / fc;
    const w2 = width * width;
    const inv = 1 / Q;

    switch (type) {
        case 0: {
            const den = Math.sqrt((1 - w2) ** 2 + (width * inv) ** 2);
            return -20 * Math.log10(Math.max(den, 0.0001));
        }
        case 1: {
            const den = Math.sqrt((1 - w2) ** 2 + (width * inv) ** 2);
            return -20 * Math.log10(Math.max(den, 0.0001)) + 20 * Math.log10(Math.max(w2, 0.0001));
        }
        case 2: {
            const den = Math.sqrt((1 - w2) ** 2 + (width * inv) ** 2);
            return -20 * Math.log10(Math.max(den, 0.0001)) + 20 * Math.log10(Math.max(width * inv, 0.0001));
        }
        case 3: {
            const num = Math.sqrt((1 - w2) ** 2);
            const den = Math.sqrt((1 - w2) ** 2 + (width * inv) ** 2);
            return 20 * Math.log10(Math.max(num / den, 0.0001));
        }
        default:
            return 0;
    }
};

const freqToX = (freq: number, width: number): number =>
    (Math.log10(freq / MIN_FREQ) / Math.log10(MAX_FREQ / MIN_FREQ)) * width;

const xToFreq = (xPos: number, width: number): number => MIN_FREQ * (MAX_FREQ / MIN_FREQ) ** (xPos / width);

const traceCurvePath = (ctx: CanvasRenderingContext2D, points: ReadonlyArray<[number, number]>): void => {
    ctx.beginPath();
    for (let index = 0; index < points.length; index++) {
        const point = points[index];
        if (!point) {
            continue;
        }
        const [xPos, yPos] = point;
        if (index === 0) {
            ctx.moveTo(xPos, yPos);
        } else {
            ctx.lineTo(xPos, yPos);
        }
    }
};

const drawFilterGrid = (
    ctx: CanvasRenderingContext2D,
    params: { width: number; height: number; zeroY: number; cutoffX: number; palette: FilterResponsePalette }
): void => {
    const { width, height, zeroY, cutoffX, palette } = params;

    ctx.strokeStyle = palette.gridColor;
    ctx.lineWidth = 1;
    ctx.setLineDash([1, 4]);
    ctx.beginPath();
    ctx.moveTo(0, zeroY);
    ctx.lineTo(width, zeroY);
    ctx.stroke();

    for (const freq of FREQ_GRID_LINES) {
        const xPos = freqToX(freq, width);
        ctx.beginPath();
        ctx.moveTo(xPos, 0);
        ctx.lineTo(xPos, height);
        ctx.stroke();
    }
    ctx.setLineDash([]);

    ctx.strokeStyle = palette.markerColor;
    ctx.setLineDash([2, 2]);
    ctx.beginPath();
    ctx.moveTo(cutoffX, 0);
    ctx.lineTo(cutoffX, height);
    ctx.stroke();
    ctx.setLineDash([]);
};

const drawFilterLabels = (
    ctx: CanvasRenderingContext2D,
    params: {
        width: number;
        height: number;
        type: number;
        isInteractive: boolean;
        dragReadout: DragReadout | null;
        palette: FilterResponsePalette;
    }
): void => {
    const { width, height, type, isInteractive, dragReadout, palette } = params;
    const isWide = width >= WIDE_THRESHOLD;
    const freqLabels = isWide ? WIDE_FREQ_LABELS : COMPACT_FREQ_LABELS;

    ctx.fillStyle = palette.labelColor;
    ctx.font = visualizerFont('mono');
    ctx.textAlign = 'center';
    for (const [label, freq] of freqLabels) {
        ctx.fillText(label, freqToX(freq, width), height - 4);
    }

    const typeLabel = FILTER_LABELS[type] ?? 'LP';
    ctx.fillStyle = palette.accentCyan;
    ctx.font = visualizerFont('sans');
    ctx.textAlign = 'right';
    ctx.fillText(typeLabel, width - 6, 12);

    if (dragReadout) {
        ctx.fillStyle = palette.valueColor;
        ctx.font = visualizerFont('mono');
        ctx.textAlign = 'left';
        ctx.fillText(`${formatFreqHz(dragReadout.cutoff)} · Q ${dragReadout.resonance.toFixed(1)}`, 6, 12);
    } else if (isInteractive) {
        ctx.fillStyle = palette.labelColor;
        ctx.font = visualizerFont('sans');
        ctx.textAlign = 'left';
        ctx.fillText('drag to adjust', 6, 12);
    }
};

const drawFilterResponse = (
    canvas: HTMLCanvasElement,
    ctx: CanvasRenderingContext2D,
    params: DrawFilterResponseParams
): void => {
    const { cutoff, resonance, filterType, width, height, isInteractive, dragReadout } = params;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const palette = readFilterResponsePalette();
    const bgGrad = ctx.createLinearGradient(0, 0, 0, height);
    bgGrad.addColorStop(0, palette.bgTop);
    bgGrad.addColorStop(1, palette.bgBottom);
    ctx.fillStyle = bgGrad;
    ctx.beginPath();
    ctx.roundRect(0, 0, width, height, 4);
    ctx.fill();

    const zeroY = height * 0.6;
    const cutoffX = freqToX(cutoff, width);
    drawFilterGrid(ctx, { width, height, zeroY, cutoffX, palette });

    const type = Math.round(filterType);
    const points: [number, number][] = [];
    for (let index = 0; index <= width; index++) {
        const freq = MIN_FREQ * (MAX_FREQ / MIN_FREQ) ** (index / width);
        const db = filterMag(freq, cutoff, resonance, type);
        const clamped = Math.max(-DB_RANGE, Math.min(DB_RANGE, db));
        const yPos = zeroY - (clamped / DB_RANGE) * zeroY;
        points.push([index, yPos]);
    }

    ctx.beginPath();
    ctx.moveTo(0, zeroY);
    for (const [xPos, yPos] of points) {
        ctx.lineTo(xPos, yPos);
    }
    ctx.lineTo(width, zeroY);
    ctx.closePath();
    const fillGrad = ctx.createLinearGradient(0, 0, 0, height);
    fillGrad.addColorStop(0, `${palette.accentCyan}28`);
    fillGrad.addColorStop(1, `${palette.accentCyan}04`);
    ctx.fillStyle = fillGrad;
    ctx.fill();

    traceCurvePath(ctx, points);
    ctx.strokeStyle = `${palette.accentCyan}30`;
    ctx.lineWidth = 5;
    ctx.stroke();

    traceCurvePath(ctx, points);
    ctx.strokeStyle = palette.accentCyan;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    const cutoffDb = filterMag(cutoff, cutoff, resonance, type);
    const dotY = zeroY - (Math.max(-DB_RANGE, Math.min(DB_RANGE, cutoffDb)) / DB_RANGE) * zeroY;
    const dotR = isInteractive ? 5 : 3;
    ctx.beginPath();
    ctx.arc(cutoffX, dotY, dotR, 0, Math.PI * 2);
    ctx.fillStyle = palette.accentCyan;
    ctx.fill();
    if (isInteractive) {
        ctx.strokeStyle = palette.valueColor;
        ctx.lineWidth = 1;
        ctx.stroke();
    }

    drawFilterLabels(ctx, { width, height, type, isInteractive, dragReadout, palette });
};

const computeFilterDrag = (xPos: number, yPos: number, width: number, height: number): DragReadout => {
    const nextCutoff = Math.round(Math.max(MIN_FREQ, Math.min(MAX_FREQ, xToFreq(xPos, width))));
    // Vertical → resonance (inverted: top = high Q), spanning `builtin-synth:filterResonance`'s 0..20 range.
    const normalizedY = 1 - Math.max(0, Math.min(1, yPos / height));
    const nextResonance = Math.round(normalizedY * 20 * 10) / 10;
    return { cutoff: nextCutoff, resonance: nextResonance };
};

export const FilterResponse = ({
    cutoff,
    resonance,
    filterType,
    width = 200,
    height = 80,
    onParamChange,
}: ClosedProps<FilterResponseProps>): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const isDraggingRef = useRef(false);
    const dragReadoutRef = useRef<DragReadout | null>(null);
    const drawRef = useRef<() => void>(() => {});
    const isInteractive = !!onParamChange;
    const fontRevision = useFontRevision();

    useEffect(() => {
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext('2d');
        if (!canvas || !ctx) {
            return undefined;
        }
        const draw = () => {
            drawFilterResponse(canvas, ctx, {
                cutoff,
                resonance,
                filterType,
                width,
                height,
                isInteractive,
                dragReadout: dragReadoutRef.current,
            });
        };
        drawRef.current = draw;
        return observeThemeRedraw(draw);
    }, [cutoff, resonance, filterType, width, height, isInteractive, fontRevision]);

    const endDrag = (pointerId?: number): void => {
        const hadDrag = isDraggingRef.current;
        isDraggingRef.current = false;
        dragReadoutRef.current = null;
        const canvas = canvasRef.current;
        if (canvas) {
            if (pointerId !== undefined) {
                releasePointerCaptureSafely(canvas, pointerId);
            }
            canvas.style.cursor = isInteractive ? 'grab' : 'default';
        }
        if (!hadDrag) {
            return;
        }
        drawRef.current();
    };

    const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
        const canvas = canvasRef.current;
        if (!onParamChange || !canvas) {
            return;
        }
        isDraggingRef.current = true;
        dragReadoutRef.current = { cutoff, resonance };
        canvas.setPointerCapture(event.pointerId);
        canvas.style.cursor = 'grabbing';
        drawRef.current();
    };

    const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
        const canvas = canvasRef.current;
        if (!isDraggingRef.current || !onParamChange || !canvas) {
            return;
        }
        const { xPos, yPos } = scalePointerCoords(event, canvas, width, height);
        const next = computeFilterDrag(xPos, yPos, width, height);
        dragReadoutRef.current = next;
        onParamChange('filterCutoff', next.cutoff);
        onParamChange('filterResonance', next.resonance);
        drawRef.current();
    };

    return (
        <canvas
            ref={canvasRef}
            style={{ width, height, cursor: isInteractive ? 'grab' : 'default' }}
            className="block rounded border border-border/40"
            aria-label="Filter frequency response — drag to adjust cutoff and resonance"
            role="img"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={(event) => endDrag(event.pointerId)}
            onPointerCancel={(event) => endDrag(event.pointerId)}
            onLostPointerCapture={() => {
                if (isDraggingRef.current) {
                    endDrag();
                }
            }}
        />
    );
};
