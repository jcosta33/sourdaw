import { canvasFont } from '#/utils/UI/canvasFont';

import { type ProofPatch } from '../../models/ProofPatch';
import {
    EQ_CHANNEL_LABELS,
    EQ_MAX_FREQ,
    EQ_MIN_FREQ,
    EQ_PLOT_LEFT,
    type EqChannelResponses,
    type EqScaleRange,
    computeEqAgreementMask,
    computeEqChannelResponses,
    eqBandHandleDb,
    eqFreqToX,
    eqGainToY,
    eqPlotHeight,
    eqPlotRight,
    formatEqShortHz,
} from '../helpers/proofEqResponseMath';

const NUM_POINTS = 414;
const MINOR_FREQS = [30, 40, 60, 70, 80, 90, 300, 400, 600, 700, 800, 900, 3000, 4000, 6000, 7000, 8000, 9000] as const;
const MAJOR_FREQS = [50, 100, 200, 500, 1000, 2000, 5000, 10000] as const;
const GRID_6_DB = [-6, -4, -2, 2, 4, 6] as const;
const GRID_18_DB = [-18, -12, -6, 6, 12, 18] as const;

type EqPalette = {
    screen: string;
    textPrimary: string;
    textTertiary: string;
    dev: string;
    bands: readonly [string, string, string, string];
    wide: string;
    grid: string;
    axis: string;
    lead: string;
    mark: string;
    quiet: string;
};

export type PaintProofEqTabInput = {
    ctx: CanvasRenderingContext2D;
    canvas: HTMLCanvasElement;
    patch: ProofPatch;
    selectedBandIndex: number;
    scaleRange: EqScaleRange;
    width: number;
    height: number;
};

type EqPaintContext = {
    ctx: CanvasRenderingContext2D;
    patch: ProofPatch;
    selectedBandIndex: number;
    scaleRange: EqScaleRange;
    width: number;
    height: number;
    palette: EqPalette;
    freqs: number[];
    responses: EqChannelResponses;
    same: boolean[];
};

function readCssToken(styles: CSSStyleDeclaration, name: string, fallback: string): string {
    const value = styles.getPropertyValue(name).trim();
    return value.length > 0 ? value : fallback;
}

function resolveEqPalette(canvas: HTMLCanvasElement): EqPalette {
    const styles = getComputedStyle(canvas);
    return {
        screen: readCssToken(styles, '--color-screen', '#040303'),
        textPrimary: readCssToken(styles, '--color-text-primary', '#f0ece7'),
        textTertiary: readCssToken(styles, '--color-text-tertiary', '#a39e98'),
        dev: readCssToken(styles, '--proof-dev', '#8ac2ce'),
        bands: [
            readCssToken(styles, '--proof-b0', '#9094cc'),
            readCssToken(styles, '--proof-b1', '#6bb3b4'),
            readCssToken(styles, '--proof-b2', '#7cc497'),
            readCssToken(styles, '--proof-b3', '#a9b073'),
        ],
        wide: readCssToken(styles, '--proof-wide', '#b3a3cb'),
        grid: readCssToken(styles, '--proof-grid', 'rgb(255 238 214 / 0.055)'),
        axis: readCssToken(styles, '--proof-axis', 'rgb(255 238 214 / 0.16)'),
        lead: readCssToken(styles, '--proof-lead', 'rgb(255 238 214 / 0.2)'),
        mark: readCssToken(styles, '--proof-mark', '#f0ece7'),
        quiet: readCssToken(styles, '--proof-quiet', '#6b655e'),
    };
}

function clampValue(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

function strokeKeepRuns(
    ctx: CanvasRenderingContext2D,
    points: ReadonlyArray<readonly [number, number]>,
    keep: (index: number) => boolean
): void {
    const count = points.length;
    let inRun = false;
    ctx.beginPath();

    for (let i = 0; i < count; i += 1) {
        const point = points[i];
        if (!point) {
            continue;
        }
        const include = keep(i) || (i > 0 && keep(i - 1)) || (i < count - 1 && keep(i + 1));
        if (include) {
            if (!inRun) {
                ctx.moveTo(point[0], point[1]);
                inRun = true;
            } else {
                ctx.lineTo(point[0], point[1]);
            }
        } else {
            inRun = false;
        }
    }

    ctx.stroke();
}

function paintEqGrid(paintCtx: EqPaintContext): void {
    const { ctx, width, height, scaleRange, palette } = paintCtx;
    const left = EQ_PLOT_LEFT;
    const right = eqPlotRight(width);
    const plotHeight = eqPlotHeight(height);
    const dbGrid = scaleRange.range === 6 ? GRID_6_DB : GRID_18_DB;

    ctx.lineWidth = 1;
    ctx.strokeStyle = palette.grid;
    ctx.globalAlpha = 0.5;
    ctx.beginPath();
    for (const freq of MINOR_FREQS) {
        const x = Number(eqFreqToX(freq, width).toFixed(1));
        ctx.moveTo(x, 0);
        ctx.lineTo(x, plotHeight);
    }
    ctx.stroke();

    ctx.globalAlpha = 1;
    ctx.beginPath();
    for (const freq of MAJOR_FREQS) {
        const x = Number(eqFreqToX(freq, width).toFixed(1));
        ctx.moveTo(x, 0);
        ctx.lineTo(x, plotHeight);
    }
    for (const db of dbGrid) {
        const y = Math.round(eqGainToY(db, height, scaleRange.full)) + 0.5;
        ctx.moveTo(left, y);
        ctx.lineTo(right, y);
    }
    ctx.stroke();
}

function paintEqBandLayer(paintCtx: EqPaintContext, bypassAlpha: number): void {
    const { ctx, patch, selectedBandIndex, scaleRange, width, height, palette, freqs, responses } = paintCtx;
    const left = EQ_PLOT_LEFT;
    const right = eqPlotRight(width);
    const zeroY = eqGainToY(0, height, scaleRange.full);

    for (let bandIndex = 0; bandIndex < patch.eqBands.length; bandIndex += 1) {
        const band = patch.eqBands[bandIndex];
        const mags = responses.bandMags[bandIndex];
        if (!band || !mags || !band.enabled) {
            continue;
        }
        const bandColor = palette.bands[bandIndex >> 1] ?? palette.bands[0];
        const isSelected = bandIndex === selectedBandIndex;
        const points = freqs.map((freq, idx): [number, number] => [
            eqFreqToX(freq, width),
            eqGainToY(clampValue(mags[idx] ?? 0, -scaleRange.full * 1.4, scaleRange.full), height, scaleRange.full),
        ]);

        ctx.beginPath();
        for (let idx = 0; idx < points.length; idx += 1) {
            const point = points[idx];
            if (!point) {
                continue;
            }
            if (idx === 0) {
                ctx.moveTo(point[0], point[1]);
            } else {
                ctx.lineTo(point[0], point[1]);
            }
        }
        ctx.lineTo(right, zeroY);
        ctx.lineTo(left, zeroY);
        ctx.closePath();
        ctx.fillStyle = bandColor;
        const fillAlpha = isSelected ? 0.35 : 0.26;
        ctx.globalAlpha = fillAlpha * bypassAlpha;
        ctx.fill();

        ctx.strokeStyle = bandColor;
        ctx.lineWidth = 1;
        const strokeAlpha = isSelected ? 1 : 0.6;
        ctx.globalAlpha = strokeAlpha * bypassAlpha;
        strokeKeepRuns(ctx, points, (idx) => Math.abs(mags[idx] ?? 0) > 0.06);
    }
}

function paintEqSumsAndAxis(paintCtx: EqPaintContext): void {
    const { ctx, patch, scaleRange, width, height, palette, freqs, responses, same } = paintCtx;
    const left = EQ_PLOT_LEFT;
    const right = eqPlotRight(width);
    const plotHeight = eqPlotHeight(height);
    const bypassAlpha = patch.eqBypassed ? 0.4 : 1;

    ctx.save();
    ctx.beginPath();
    ctx.rect(left, 0, right - left, plotHeight);
    ctx.clip();

    paintEqBandLayer(paintCtx, bypassAlpha);

    ctx.globalAlpha = 1;
    ctx.strokeStyle = palette.axis;
    ctx.lineWidth = 1;
    const axisY = Math.round(eqGainToY(0, height, scaleRange.full)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(left, axisY);
    ctx.lineTo(right, axisY);
    ctx.stroke();

    const toPoints = (values: readonly number[]): Array<[number, number]> =>
        freqs.map((freq, idx) => {
            const clamped = clampValue(values[idx] ?? 0, -scaleRange.full * 1.4, scaleRange.full * 1.4);
            return [eqFreqToX(freq, width), eqGainToY(clamped, height, scaleRange.full)];
        });
    const midPoints = toPoints(responses.mid);
    const sidePoints = toPoints(responses.side);

    ctx.globalAlpha = bypassAlpha;
    ctx.strokeStyle = palette.wide;
    ctx.lineWidth = 2;
    ctx.setLineDash([7, 3]);
    strokeKeepRuns(ctx, sidePoints, (idx) => !same[idx]);
    ctx.setLineDash([]);

    ctx.strokeStyle = palette.mark;
    ctx.lineWidth = 2;
    strokeKeepRuns(ctx, midPoints, (idx) => !same[idx]);

    ctx.strokeStyle = palette.dev;
    ctx.lineWidth = 2.4;
    strokeKeepRuns(ctx, midPoints, (idx) => Boolean(same[idx]));

    ctx.restore();
}

function paintSingleEqHandle({
    paintCtx,
    band,
    bandIndex,
}: {
    paintCtx: EqPaintContext;
    band: ProofPatch['eqBands'][number];
    bandIndex: number;
}): void {
    const { ctx, selectedBandIndex, scaleRange, width, height, palette } = paintCtx;
    const plotHeight = eqPlotHeight(height);
    const bypassed = paintCtx.patch.eqBypassed;
    const bypassAlpha = bypassed ? 0.4 : 1;
    const x = eqFreqToX(band.freq, width);
    const y = eqGainToY(eqBandHandleDb(band), height, scaleRange.full);
    const isSelected = bandIndex === selectedBandIndex;

    let color = palette.quiet;
    if (band.enabled) {
        color = palette.bands[bandIndex >> 1] ?? palette.bands[0];
    }

    if (isSelected) {
        ctx.globalAlpha = bypassAlpha;
        ctx.strokeStyle = palette.lead;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, y + 11);
        ctx.lineTo(x, plotHeight);
        ctx.stroke();
    }

    ctx.globalAlpha = bypassAlpha;
    ctx.beginPath();
    ctx.arc(x, y, 10, 0, Math.PI * 2);
    ctx.fillStyle = isSelected && band.enabled ? color : palette.screen;
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4;
    ctx.stroke();

    ctx.globalAlpha = 1;
    let labelColor = palette.textTertiary;
    if (isSelected && band.enabled && !bypassed) {
        labelColor = palette.screen;
    } else if (band.enabled) {
        labelColor = palette.textPrimary;
    }
    ctx.fillStyle = labelColor;
    ctx.fillText(String(bandIndex + 1), Number(x.toFixed(1)), Number((y + 4).toFixed(1)));
}

function paintEqHandles(paintCtx: EqPaintContext): void {
    const { ctx, patch } = paintCtx;
    ctx.font = canvasFont({ family: 'sans', sizePx: 11 });
    ctx.textAlign = 'center';

    for (let bandIndex = 0; bandIndex < patch.eqBands.length; bandIndex += 1) {
        const band = patch.eqBands[bandIndex];
        if (!band) {
            continue;
        }
        paintSingleEqHandle({ paintCtx, band, bandIndex });
    }
}

function paintEqLegendAndLabels(paintCtx: EqPaintContext): void {
    const { ctx, scaleRange, width, height, palette } = paintCtx;
    const left = EQ_PLOT_LEFT;
    const right = eqPlotRight(width);
    const dbGrid = scaleRange.range === 6 ? GRID_6_DB : GRID_18_DB;
    const legendColors = [palette.dev, palette.mark, palette.wide] as const;

    ctx.globalAlpha = 1;
    ctx.font = canvasFont({ family: 'sans', sizePx: 11 });

    for (let i = 0; i < EQ_CHANNEL_LABELS.length; i += 1) {
        const label = EQ_CHANNEL_LABELS[i];
        const color = legendColors[i];
        if (!label || !color) {
            continue;
        }
        const x0 = right - 150 + i * 54;
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.setLineDash(i === 2 ? [5, 2] : []);
        ctx.beginPath();
        ctx.moveTo(x0, 16);
        ctx.lineTo(x0 + 12, 16);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.fillStyle = palette.textTertiary;
        ctx.textAlign = 'left';
        ctx.fillText(label, x0 + 17, 20);
    }

    ctx.fillStyle = palette.textTertiary;
    ctx.textAlign = 'right';
    for (const db of [...dbGrid, 0]) {
        const y = Math.round(eqGainToY(db, height, scaleRange.full)) + 4;
        let label = '0';
        if (db > 0) {
            label = `+${db}`;
        } else if (db < 0) {
            label = `−${-db}`;
        }
        ctx.fillText(label, 30, y);
    }

    ctx.textAlign = 'left';
    ctx.fillText('dB', 12, height - 8);
    ctx.fillText('20 Hz', left, height - 8);

    ctx.textAlign = 'center';
    for (const freq of MAJOR_FREQS) {
        ctx.fillText(formatEqShortHz(freq), Number(eqFreqToX(freq, width).toFixed(1)), height - 8);
    }

    ctx.textAlign = 'right';
    ctx.fillText('20k', right, height - 8);
}

export function paintProofEqTabPicture({
    ctx,
    canvas,
    patch,
    selectedBandIndex,
    scaleRange,
    width,
    height,
}: PaintProofEqTabInput): void {
    ctx.clearRect(0, 0, width, height);

    const freqs = Array.from(
        { length: NUM_POINTS },
        (_, i) => EQ_MIN_FREQ * (EQ_MAX_FREQ / EQ_MIN_FREQ) ** (i / (NUM_POINTS - 1))
    );
    const responses = computeEqChannelResponses(patch.eqBands, freqs);
    const same = computeEqAgreementMask(responses.mid, responses.side);

    const paintCtx: EqPaintContext = {
        ctx,
        patch,
        selectedBandIndex,
        scaleRange,
        width,
        height,
        palette: resolveEqPalette(canvas),
        freqs,
        responses,
        same,
    };

    paintEqGrid(paintCtx);
    paintEqSumsAndAxis(paintCtx);
    paintEqHandles(paintCtx);
    paintEqLegendAndLabels(paintCtx);
}
