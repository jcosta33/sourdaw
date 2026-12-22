import { sourceAtWarpedBeat, warpedBeatAtSource, type WarpMap } from '#/utils/audioWarpMap';

export type WarpMarkerView = {
    id: string;
    originalBeat: number;
    warpedBeat: number;
    origin?: 'user' | 'transient-auto' | 'grid-snap';
    confidence?: number;
    locked?: boolean;
};

export type WaveformDrawing = {
    canvas: HTMLCanvasElement;
    context: CanvasRenderingContext2D;
    peaks: Float32Array | null;
    sourceId: string | null;
    width: number;
    height: number;
    backingWidth: number;
    backingHeight: number;
    containerWidth: number;
    dpr: number;
    beatWidth: number;
    scrollLeft: number;
    windowsKey: string;
    background: string;
    cssWidth: string;
    cssHeight: string;
    markers: WarpMarkerView[];
    warpEnabled: boolean;
    warpReferenceTempo: number | null;
    sourceSeconds: number;
    strokeStyle: CanvasRenderingContext2D['strokeStyle'];
};

export type XRange = { startX: number; endX: number };

export type PaintWaveformCanvasInput = {
    ctx: CanvasRenderingContext2D;
    background: string;
    width: number;
    height: number;
    beatWidth: number;
    peaks: Float32Array | null;
    binRange: { first: number; last: number };
    windows: readonly XRange[];
    markers: readonly WarpMarkerView[];
    warpMap?: WarpMap | null;
    sourceSeconds?: number;
};

const VIRTUALIZE_THRESHOLD = 200;
// Chromium 73+ per-side canvas limit: a 2D canvas wider or taller than this many backing pixels stays blank.
const MAX_CANVAS_DIMENSION = 65535;
// Chromium 73+ canvas area limit: 16384 x 16384 backing pixels.
const MAX_CANVAS_AREA = 268435456;
const PEAK_BIN_MARGIN = 16;

export function visibleMarkers(
    markers: ReadonlyArray<WarpMarkerView>,
    beatWidth: number,
    scrollLeft: number,
    containerWidth: number
): WarpMarkerView[] {
    if (markers.length <= VIRTUALIZE_THRESHOLD || containerWidth <= 0) {
        return [...markers];
    }
    const minX = scrollLeft - 16;
    const maxX = scrollLeft + containerWidth + 16;
    return markers.filter((m) => {
        const x = m.warpedBeat * beatWidth;
        return x >= minX && x <= maxX;
    });
}

/** The parts of [0, width] outside every audible window, left to right. */
export function dimmedRanges(windows: readonly XRange[], width: number): { x: number; width: number }[] {
    const ranges: { x: number; width: number }[] = [];
    let cursor = 0;
    for (const window of windows) {
        const start = Math.min(window.startX, width);
        if (start > cursor) {
            ranges.push({ x: cursor, width: start - cursor });
        }
        cursor = Math.max(cursor, window.endX);
    }
    if (cursor < width) {
        ranges.push({ x: cursor, width: width - cursor });
    }
    return ranges;
}

/** Inclusive peak-bin span covering the viewport plus a margin; every bin while the viewport is unmeasured. */
export function visibleBinRange(
    scrollLeft: number,
    viewportWidth: number,
    binCount: number,
    warp?: { map: WarpMap; sourceSeconds: number; beatWidth: number } | null
): { first: number; last: number } {
    if (viewportWidth <= 0) {
        return { first: 0, last: binCount - 1 };
    }
    if (warp && warp.sourceSeconds > 0 && warp.beatWidth > 0) {
        const minBeat = (scrollLeft - PEAK_BIN_MARGIN) / warp.beatWidth;
        const maxBeat = (scrollLeft + viewportWidth + PEAK_BIN_MARGIN) / warp.beatWidth;
        const minSource = sourceAtWarpedBeat(warp.map, minBeat);
        const maxSource = sourceAtWarpedBeat(warp.map, maxBeat);
        return {
            first: Math.max(0, Math.floor((minSource / warp.sourceSeconds) * binCount)),
            last: Math.min(binCount - 1, Math.ceil((maxSource / warp.sourceSeconds) * binCount)),
        };
    }
    return {
        first: Math.max(0, Math.floor(scrollLeft) - PEAK_BIN_MARGIN),
        last: Math.min(binCount - 1, Math.ceil(scrollLeft + viewportWidth) + PEAK_BIN_MARGIN),
    };
}

export function backingPixelRatio(devicePixelRatio: number, width: number, height: number): number {
    return Math.min(
        devicePixelRatio,
        MAX_CANVAS_DIMENSION / width,
        MAX_CANVAS_DIMENSION / height,
        Math.sqrt(MAX_CANVAS_AREA / (width * height))
    );
}

export function strokeBeatGrid(
    ctx: CanvasRenderingContext2D,
    { width, height, beatWidth }: { width: number; height: number; beatWidth: number },
    style: string,
    includesBeat: (beat: number) => boolean
): void {
    ctx.strokeStyle = style;
    ctx.beginPath();
    for (let beat = 0; beat < width / beatWidth; beat++) {
        if (includesBeat(beat)) {
            ctx.moveTo(beat * beatWidth, 0);
            ctx.lineTo(beat * beatWidth, height);
        }
    }
    ctx.stroke();
}

export function markerColor(marker: WarpMarkerView): string {
    const origin = marker.origin ?? 'user';
    if (origin === 'transient-auto') {
        const confidence = marker.confidence ?? 1;
        const alpha = 0.35 + 0.55 * Math.max(0, Math.min(1, confidence));
        return `rgba(99, 160, 214, ${alpha.toFixed(2)})`;
    }
    if (origin === 'grid-snap') {
        return 'rgba(120, 190, 130, 0.85)';
    }
    return 'rgba(220, 150, 60, 0.9)';
}

export function sameMarkerVisuals(previous: readonly WarpMarkerView[], current: readonly WarpMarkerView[]): boolean {
    return (
        previous.length === current.length &&
        previous.every((marker, index) => {
            const other = current[index];
            return (
                other !== undefined &&
                marker.id === other.id &&
                marker.originalBeat === other.originalBeat &&
                marker.warpedBeat === other.warpedBeat &&
                marker.origin === other.origin &&
                marker.confidence === other.confidence &&
                marker.locked === other.locked
            );
        })
    );
}

function sameCanvasTarget(previous: WaveformDrawing, current: WaveformDrawing): boolean {
    return (
        previous.canvas === current.canvas &&
        previous.context === current.context &&
        previous.peaks === current.peaks &&
        previous.sourceId === current.sourceId
    );
}

function sameCanvasBacking(previous: WaveformDrawing, current: WaveformDrawing): boolean {
    return (
        current.canvas.width === current.backingWidth &&
        current.canvas.height === current.backingHeight &&
        current.canvas.style.width === previous.cssWidth &&
        current.canvas.style.height === previous.cssHeight &&
        // Even a same-size backing assignment or context.reset() erases pixels and
        // resets strokeStyle to black. Every completed draw leaves a nonblack grid/marker stroke.
        previous.strokeStyle === current.context.strokeStyle
    );
}

function sameDrawParameters(previous: WaveformDrawing, current: WaveformDrawing): boolean {
    return (
        previous.width === current.width &&
        previous.height === current.height &&
        previous.containerWidth === current.containerWidth &&
        previous.dpr === current.dpr &&
        previous.beatWidth === current.beatWidth &&
        previous.scrollLeft === current.scrollLeft &&
        previous.windowsKey === current.windowsKey &&
        previous.background === current.background &&
        previous.warpEnabled === current.warpEnabled &&
        previous.warpReferenceTempo === current.warpReferenceTempo &&
        previous.sourceSeconds === current.sourceSeconds
    );
}

export function sameWaveformDrawing(previous: WaveformDrawing | null, current: WaveformDrawing): boolean {
    return (
        previous !== null &&
        sameCanvasTarget(previous, current) &&
        sameCanvasBacking(previous, current) &&
        sameDrawParameters(previous, current) &&
        sameMarkerVisuals(previous.markers, current.markers)
    );
}

function paintWaveformPeaks({
    ctx,
    peaks,
    binRange,
    midY,
    beatWidth,
    warpMap,
    sourceSeconds,
}: {
    ctx: CanvasRenderingContext2D;
    peaks: Float32Array | null;
    binRange: { first: number; last: number };
    midY: number;
    beatWidth: number;
    warpMap?: WarpMap | null;
    sourceSeconds?: number;
}): void {
    if (!peaks || binRange.first > binRange.last || !peaks.some((v) => v > 0)) {
        return;
    }
    const useWarp = warpMap !== null && warpMap !== undefined && sourceSeconds !== undefined && sourceSeconds > 0;
    const xForBin = (i: number): number =>
        useWarp ? warpedBeatAtSource(warpMap, (i / peaks.length) * sourceSeconds) * beatWidth : i;
    ctx.fillStyle = 'rgba(90,150,115,0.5)';
    ctx.beginPath();
    ctx.moveTo(xForBin(binRange.first), midY);
    for (let i = binRange.first; i <= binRange.last; i++) {
        const peak = peaks[i];
        if (peak === undefined) {
            continue;
        }
        ctx.lineTo(xForBin(i), midY - peak * midY * 0.9);
    }
    ctx.lineTo(xForBin(binRange.last), midY);
    for (let i = binRange.last; i >= binRange.first; i--) {
        const peak = peaks[i];
        if (peak === undefined) {
            continue;
        }
        ctx.lineTo(xForBin(i), midY + peak * midY * 0.9);
    }
    ctx.closePath();
    ctx.fill();
}

function paintDimmedSpans(
    ctx: CanvasRenderingContext2D,
    windows: readonly XRange[],
    layout: { width: number; height: number }
): void {
    // Source outside the clip's audible windows stays visible, dimmed.
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    for (const range of dimmedRanges(windows, layout.width)) {
        ctx.fillRect(range.x, 0, range.width, layout.height);
    }
}

function paintBeatGrid(
    ctx: CanvasRenderingContext2D,
    layout: { width: number; height: number; beatWidth: number }
): void {
    strokeBeatGrid(ctx, layout, 'rgba(255,255,255,0.03)', (beat) => beat % 4 !== 0);
    strokeBeatGrid(ctx, layout, 'rgba(255,255,255,0.1)', (beat) => beat % 4 === 0);
}

function paintWarpMarkers(
    ctx: CanvasRenderingContext2D,
    markers: readonly WarpMarkerView[],
    layout: { width: number; height: number; beatWidth: number }
): void {
    const { width, height, beatWidth } = layout;
    for (const marker of markers) {
        const x = marker.warpedBeat * beatWidth;
        if (x < -16 || x > width + 16) {
            continue;
        }
        const color = markerColor(marker);
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        ctx.stroke();
        ctx.lineWidth = 1;

        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(x - 5, 0);
        ctx.lineTo(x + 5, 0);
        ctx.lineTo(x, 8);
        ctx.closePath();
        ctx.fill();

        if (marker.locked) {
            ctx.fillStyle = 'rgba(255,255,255,0.8)';
            ctx.fillRect(x - 2, 10, 4, 4);
        }
    }
}

export function paintWaveformCanvas({
    ctx,
    background,
    width,
    height,
    beatWidth,
    peaks,
    binRange,
    windows,
    markers,
    warpMap,
    sourceSeconds,
}: PaintWaveformCanvasInput): void {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);

    const midY = height / 2;
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(width, midY);
    ctx.stroke();

    paintWaveformPeaks({ ctx, peaks, binRange, midY, beatWidth, warpMap, sourceSeconds });
    paintDimmedSpans(ctx, windows, { width, height });
    paintBeatGrid(ctx, { width, height, beatWidth });
    paintWarpMarkers(ctx, markers, { width, height, beatWidth });
}
