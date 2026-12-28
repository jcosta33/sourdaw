/**
 * EQ Curve — Interactive 3-band parametric EQ visualization.
 *
 * Drag band dots horizontally to change frequency, vertically to change gain.
 * Log frequency axis (20 Hz – 20 kHz), linear dB axis (±24 dB).
 */
import { type ReactElement, useRef, useEffect } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { resolveToken } from '#/utils/UI/resolveToken';

type EQCurveProps = {
    lowGain: number;
    lowFreq: number;
    lowQ: number;
    midGain: number;
    midFreq: number;
    midQ: number;
    highGain: number;
    highFreq: number;
    highQ: number;
    width?: number;
    height?: number;
    onParamChange?: (paramId: string, value: number) => void;
    onActiveBandChange?: (band: 'low' | 'mid' | 'high' | null) => void;
    onGestureStart?: () => number;
    isGestureCurrent?: (token: number) => boolean;
    onGestureCommit?: () => void;
    onGestureCancel?: () => void;
};

type BandId = 'low' | 'mid' | 'high';

type BandState = {
    id: BandId;
    freq: number;
    gain: number;
    q: number;
};

type EQCurvePalette = {
    bgTop: string;
    bgBottom: string;
    accentCyan: string;
    labelColor: string;
    valueColor: string;
    gridColor: string;
    zeroLineColor: string;
    bandLow: string;
    bandMid: string;
    bandHigh: string;
};

type ActiveDragState = {
    band: BandId;
    freq: number;
    gain: number;
};

type CurveGesture = {
    pointerId: number;
    token: number;
    isCurrent: EQCurveProps['isGestureCurrent'];
    commit: EQCurveProps['onGestureCommit'];
    cancel: EQCurveProps['onGestureCancel'];
};

type DrawEQCurveParams = {
    bands: ReadonlyArray<BandState>;
    width: number;
    height: number;
    isInteractive: boolean;
    activeDrag: ActiveDragState | null;
};

const peakingMag = (freq: number, fc: number, gainDb: number, Q: number): number => {
    if (Math.abs(gainDb) < 0.01) {
        return 0;
    }
    const width = freq / fc;
    const w2 = width * width;
    const bw = width / Q;
    const A = 10 ** (gainDb / 40);
    const num = (1 - w2) ** 2 + (bw * A) ** 2;
    const den = (1 - w2) ** 2 + (bw / A) ** 2;
    return 10 * Math.log10(num / den);
};

const MIN_FREQ = 20;
const MAX_FREQ = 20000;
const DB_RANGE = 24;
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

const freqToX = (freq: number, width: number): number =>
    (Math.log10(freq / MIN_FREQ) / Math.log10(MAX_FREQ / MIN_FREQ)) * width;

const xToFreq = (xPos: number, width: number): number => MIN_FREQ * (MAX_FREQ / MIN_FREQ) ** (xPos / width);

const BAND_FREQ_PARAMS: Record<BandId, string> = {
    low: 'eq-low-freq',
    mid: 'eq-mid-freq',
    high: 'eq-high-freq',
};
const BAND_GAIN_PARAMS: Record<BandId, string> = {
    low: 'eq-low-gain',
    mid: 'eq-mid-gain',
    high: 'eq-high-gain',
};
const BAND_FREQ_RANGES: Record<BandId, [number, number]> = {
    low: [20, 500],
    mid: [200, 8000],
    high: [2000, 20000],
};

const readEQCurvePalette = (): EQCurvePalette => ({
    bgTop: resolveToken('--color-bg-well', '#0e0c0b'),
    bgBottom: resolveToken('--color-bg-panelInset', '#070503'),
    accentCyan: resolveToken('--color-accent-cyan', '#7fb8c4'),
    labelColor: resolveToken('--color-text-secondary', '#a3a3a3'),
    valueColor: resolveToken('--color-text-primary', '#eaeaea'),
    gridColor: resolveToken('--color-meter-grid', 'rgba(255, 255, 255, 0.08)'),
    zeroLineColor: resolveToken('--color-meter-peakHold', 'rgba(255, 255, 255, 0.4)'),
    bandLow: resolveToken('--color-accent-orange', '#f1a54b'),
    bandMid: resolveToken('--color-accent-cyan', '#7fb8c4'),
    bandHigh: resolveToken('--color-accent-lavender', '#a89bc4'),
});

const bandColorFromPalette = (palette: EQCurvePalette, id: BandId): string => {
    if (id === 'low') {
        return palette.bandLow;
    }
    if (id === 'mid') {
        return palette.bandMid;
    }
    return palette.bandHigh;
};

const formatFreqHz = (hz: number): string => (hz >= 1000 ? `${(hz / 1000).toFixed(1)} kHz` : `${Math.round(hz)} Hz`);

const formatDb = (gain: number): string => {
    if (Math.abs(gain) < 0.05) {
        return '0.0 dB';
    }
    return gain > 0 ? `+${gain.toFixed(1)} dB` : `${gain.toFixed(1)} dB`;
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

const combinedBandGainDb = (freq: number, bands: ReadonlyArray<BandState>): number => {
    let total = 0;
    for (const band of bands) {
        total += peakingMag(freq, band.freq, band.gain, band.q);
    }
    return total;
};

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

const drawEQGrid = (
    ctx: CanvasRenderingContext2D,
    params: { width: number; height: number; zeroY: number; palette: EQCurvePalette }
): void => {
    const { width, height, zeroY, palette } = params;

    ctx.strokeStyle = palette.zeroLineColor;
    ctx.lineWidth = 1;
    ctx.setLineDash([1, 4]);
    ctx.beginPath();
    ctx.moveTo(0, zeroY);
    ctx.lineTo(width, zeroY);
    ctx.stroke();

    ctx.strokeStyle = palette.gridColor;
    for (const freq of FREQ_GRID_LINES) {
        const xPos = freqToX(freq, width);
        ctx.beginPath();
        ctx.moveTo(xPos, 0);
        ctx.lineTo(xPos, height);
        ctx.stroke();
    }
    for (const db of [-12, 12]) {
        const yPos = zeroY - (db / DB_RANGE) * (height / 2);
        ctx.beginPath();
        ctx.moveTo(0, yPos);
        ctx.lineTo(width, yPos);
        ctx.stroke();
    }
    ctx.setLineDash([]);
};

const computeBandLabelPosition = (
    bx: number,
    by: number,
    dotR: number,
    size: { width: number; height: number }
): { labelX: number; labelY: number } => {
    const labelX = Math.max(8, Math.min(size.width - 8, bx));
    const aboveY = by - dotR - 4;
    let labelY = aboveY < 12 ? by + dotR + 11 : aboveY;
    if (aboveY < 12 && labelX < 100) {
        labelY = Math.max(labelY, 24);
    }
    return { labelX, labelY: Math.min(labelY, size.height - 16) };
};

const drawEQBandDots = (
    ctx: CanvasRenderingContext2D,
    params: {
        bands: ReadonlyArray<BandState>;
        width: number;
        height: number;
        zeroY: number;
        isInteractive: boolean;
        activeDrag: ActiveDragState | null;
        palette: EQCurvePalette;
    }
): void => {
    const { bands, width, height, zeroY, isInteractive, activeDrag, palette } = params;
    const isWide = width >= WIDE_THRESHOLD;
    const baseRadius = isInteractive ? 6 : 3;
    const fontSize = isWide ? 10 : 9;

    for (const band of bands) {
        const isActive = activeDrag?.band === band.id;
        const bx = freqToX(band.freq, width);
        const totalDb = combinedBandGainDb(band.freq, bands);
        const by = zeroY - (Math.max(-DB_RANGE, Math.min(DB_RANGE, totalDb)) / DB_RANGE) * (height / 2);
        const dotR = isActive ? baseRadius + 2 : baseRadius;
        const color = bandColorFromPalette(palette, band.id);

        if (isActive) {
            ctx.save();
            ctx.strokeStyle = color;
            ctx.globalAlpha = 0.5;
            ctx.lineWidth = 1;
            ctx.setLineDash([2, 2]);
            ctx.beginPath();
            ctx.moveTo(bx, 0);
            ctx.lineTo(bx, height);
            ctx.moveTo(0, by);
            ctx.lineTo(width, by);
            ctx.stroke();
            ctx.restore();
        }

        ctx.beginPath();
        ctx.arc(bx, by, dotR, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        if (isInteractive || isActive) {
            ctx.strokeStyle = palette.valueColor;
            ctx.lineWidth = isActive ? 2 : 1.5;
            ctx.stroke();
        } else {
            ctx.strokeStyle = palette.bgBottom;
            ctx.lineWidth = 1;
            ctx.stroke();
        }

        if (isInteractive) {
            const { labelX, labelY } = computeBandLabelPosition(bx, by, dotR, { width, height });
            ctx.fillStyle = color;
            ctx.font = `bold ${fontSize}px monospace`;
            ctx.textAlign = 'center';
            ctx.fillText(band.id.toUpperCase().slice(0, 1), labelX, labelY);
        }
    }
};

const drawEQLabels = (
    ctx: CanvasRenderingContext2D,
    params: {
        width: number;
        height: number;
        zeroY: number;
        isInteractive: boolean;
        activeDrag: ActiveDragState | null;
        palette: EQCurvePalette;
    }
): void => {
    const { width, height, zeroY, isInteractive, activeDrag, palette } = params;
    const isWide = width >= WIDE_THRESHOLD;
    const fontSize = isWide ? 10 : 9;
    const freqLabels = isWide ? WIDE_FREQ_LABELS : COMPACT_FREQ_LABELS;

    ctx.fillStyle = palette.labelColor;
    ctx.font = `${fontSize}px monospace`;
    ctx.textAlign = 'center';
    for (const [label, freq] of freqLabels) {
        ctx.fillText(label, freqToX(freq, width), height - 4);
    }

    ctx.font = '9px monospace';
    ctx.textAlign = 'left';
    const plus12Y = zeroY - (12 / DB_RANGE) * (height / 2);
    const minus12Y = zeroY - (-12 / DB_RANGE) * (height / 2);
    ctx.fillText('+12', 6, plus12Y + 3);
    ctx.fillText('-12', 6, minus12Y + 3);
    if (height >= 100) {
        ctx.fillText('0 dB', 6, zeroY + 3);
    }

    if (activeDrag) {
        ctx.fillStyle = palette.valueColor;
        ctx.font = `bold ${fontSize}px monospace`;
        ctx.textAlign = 'left';
        ctx.fillText(
            `${activeDrag.band.toUpperCase()} · ${formatFreqHz(activeDrag.freq)} · ${formatDb(activeDrag.gain)}`,
            6,
            12
        );
    } else if (isInteractive) {
        ctx.fillStyle = palette.labelColor;
        ctx.font = `${fontSize}px system-ui`;
        ctx.textAlign = 'left';
        ctx.fillText('drag bands', 6, 12);
    }
};

const drawEQCurve = (canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D, params: DrawEQCurveParams): void => {
    const { bands, width, height, isInteractive, activeDrag } = params;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const palette = readEQCurvePalette();
    const bgGrad = ctx.createLinearGradient(0, 0, 0, height);
    bgGrad.addColorStop(0, palette.bgTop);
    bgGrad.addColorStop(1, palette.bgBottom);
    ctx.fillStyle = bgGrad;
    ctx.beginPath();
    ctx.roundRect(0, 0, width, height, 4);
    ctx.fill();

    const zeroY = height / 2;
    drawEQGrid(ctx, { width, height, zeroY, palette });

    const points: [number, number][] = [];
    for (let index = 0; index <= width; index++) {
        const logFreq = MIN_FREQ * (MAX_FREQ / MIN_FREQ) ** (index / width);
        const totalDb = combinedBandGainDb(logFreq, bands);
        const clampedDb = Math.max(-DB_RANGE, Math.min(DB_RANGE, totalDb));
        const yPos = zeroY - (clampedDb / DB_RANGE) * (height / 2);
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
    fillGrad.addColorStop(0, `${palette.accentCyan}30`);
    fillGrad.addColorStop(1, `${palette.accentCyan}05`);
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

    drawEQBandDots(ctx, { bands, width, height, zeroY, isInteractive, activeDrag, palette });
    drawEQLabels(ctx, { width, height, zeroY, isInteractive, activeDrag, palette });
};

const findNearestBand = (xPos: number, bands: ReadonlyArray<BandState>, width: number): BandState | null => {
    let closest: BandState | null = null;
    let minDist = 20;
    for (const band of bands) {
        const bx = freqToX(band.freq, width);
        const dist = Math.abs(xPos - bx);
        if (dist < minDist) {
            minDist = dist;
            closest = band;
        }
    }
    return closest;
};

const computeEqDrag = (
    band: BandId,
    point: { xPos: number; yPos: number },
    size: { width: number; height: number }
): ActiveDragState => {
    const [minF, maxF] = BAND_FREQ_RANGES[band];
    const freq = Math.round(Math.max(minF, Math.min(maxF, xToFreq(point.xPos, size.width))));
    const zeroY = size.height / 2;
    const db = -((point.yPos - zeroY) / (size.height / 2)) * DB_RANGE;
    const gain = Math.max(-DB_RANGE, Math.min(DB_RANGE, Math.round(db * 2) / 2));
    return { band, freq, gain };
};

function beginGestureToken(
    onGestureStart: (() => number) | undefined,
    isGestureCurrent: ((token: number) => boolean) | undefined
): number | undefined {
    const token = onGestureStart?.() ?? 0;
    if (token < 0 || (isGestureCurrent && !isGestureCurrent(token))) {
        return undefined;
    }
    return token;
}

function finishGesture(gesture: CurveGesture | null, commit: boolean): void {
    if (!gesture) {
        return;
    }
    if (commit) {
        gesture.commit?.();
    } else {
        gesture.cancel?.();
    }
}

export const EQCurve = ({
    lowGain,
    lowFreq,
    lowQ,
    midGain,
    midFreq,
    midQ,
    highGain,
    highFreq,
    highQ,
    width = 200,
    height = 80,
    onParamChange,
    onActiveBandChange,
    onGestureStart,
    isGestureCurrent,
    onGestureCommit,
    onGestureCancel,
}: ClosedProps<EQCurveProps>): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const activeDragRef = useRef<ActiveDragState | null>(null);
    const gestureRef = useRef<CurveGesture | null>(null);
    const onActiveBandChangeRef = useRef(onActiveBandChange);
    const drawRef = useRef<() => void>(() => {});
    const isInteractive = !!onParamChange;

    useEffect(() => {
        onActiveBandChangeRef.current = onActiveBandChange;
    }, [onActiveBandChange]);

    useEffect(
        () => () => {
            if (activeDragRef.current !== null) {
                activeDragRef.current = null;
                onActiveBandChangeRef.current?.(null);
                gestureRef.current?.cancel?.();
                gestureRef.current = null;
            }
        },
        []
    );

    useEffect(() => {
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext('2d');
        if (!canvas || !ctx) {
            return undefined;
        }
        const bands: BandState[] = [
            { id: 'low', freq: lowFreq, gain: lowGain, q: lowQ },
            { id: 'mid', freq: midFreq, gain: midGain, q: midQ },
            { id: 'high', freq: highFreq, gain: highGain, q: highQ },
        ];
        const draw = () => {
            drawEQCurve(canvas, ctx, { bands, width, height, isInteractive, activeDrag: activeDragRef.current });
        };
        drawRef.current = draw;
        return observeThemeRedraw(draw);
    }, [lowGain, lowFreq, lowQ, midGain, midFreq, midQ, highGain, highFreq, highQ, width, height, isInteractive]);

    const endDrag = (commit: boolean, pointerId?: number): void => {
        const gesture = gestureRef.current;
        if (gesture && pointerId !== undefined && gesture.pointerId !== pointerId) {
            return;
        }
        const hadDrag = activeDragRef.current !== null;
        activeDragRef.current = null;
        gestureRef.current = null;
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
        onActiveBandChangeRef.current?.(null);
        drawRef.current();
        finishGesture(gesture, commit);
    };

    const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
        const canvas = canvasRef.current;
        if (!onParamChange || !canvas || activeDragRef.current !== null) {
            return;
        }
        const bands: BandState[] = [
            { id: 'low', freq: lowFreq, gain: lowGain, q: lowQ },
            { id: 'mid', freq: midFreq, gain: midGain, q: midQ },
            { id: 'high', freq: highFreq, gain: highGain, q: highQ },
        ];
        const { xPos } = scalePointerCoords(event, canvas, width, height);
        const band = findNearestBand(xPos, bands, width);
        if (!band) {
            return;
        }
        const token = beginGestureToken(onGestureStart, isGestureCurrent);
        if (token === undefined) {
            return;
        }
        gestureRef.current = {
            pointerId: event.pointerId,
            token,
            isCurrent: isGestureCurrent,
            commit: onGestureCommit,
            cancel: onGestureCancel,
        };
        activeDragRef.current = { band: band.id, freq: band.freq, gain: band.gain };
        onActiveBandChange?.(band.id);
        canvas.setPointerCapture(event.pointerId);
        canvas.style.cursor = 'grabbing';
        drawRef.current();
    };

    const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
        const activeDrag = activeDragRef.current;
        const canvas = canvasRef.current;
        if (!activeDrag || !onParamChange || !canvas) {
            return;
        }
        const gesture = gestureRef.current;
        if (gesture && gesture.pointerId !== event.pointerId) {
            return;
        }
        if (gesture?.isCurrent && !gesture.isCurrent(gesture.token)) {
            endDrag(false);
            return;
        }
        const point = scalePointerCoords(event, canvas, width, height);
        const next = computeEqDrag(activeDrag.band, point, { width, height });
        activeDragRef.current = next;
        onParamChange(BAND_FREQ_PARAMS[next.band], next.freq);
        onParamChange(BAND_GAIN_PARAMS[next.band], next.gain);
        drawRef.current();
    };

    return (
        <canvas
            ref={canvasRef}
            style={{ width, height, cursor: isInteractive ? 'grab' : 'default' }}
            className="block rounded border border-border/40"
            aria-label="EQ frequency response — drag band dots to adjust"
            role="img"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={(event) => endDrag(true, event.pointerId)}
            onPointerCancel={(event) => endDrag(false, event.pointerId)}
            onLostPointerCapture={(event) => {
                if (activeDragRef.current !== null) {
                    endDrag(false, event.pointerId);
                }
            }}
        />
    );
};
